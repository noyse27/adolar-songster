import { PoolClient } from 'pg';
import { pool } from '../db/pool';
import { RoundEngineError } from './errors';
import { checkForWinOrTie, finishGame } from './matchOutcome';
import { selectSongForGame } from './songPool';
import { fetchTimeline, findSortedInsertIndex, insertCardAndReindex, isPlacementCorrect } from './timeline';
import { resolveClaimWinner } from './tokenRace';
import { broadcastGame } from '../realtime/broadcast';
import { startReadyWindow } from './roundReadyWindow';
import { scheduleAutoClose } from './tableRestart';
import { storeGameEvent } from './debugLogging';
import {
  BONUS_WINDOW_MS,
  COUNTDOWN_MS,
  SONG_DURATION_MS,
  TOKENS_PER_PLAYER,
  TOKEN_CLAIM_GRACE_MS,
  TOKEN_OTHERS_WINDOW_MS,
  TOKEN_SOLO_WINDOW_MS,
} from './roundConfig';

export { BONUS_WINDOW_MS, COUNTDOWN_MS, SONG_DURATION_MS, TOKEN_CLAIM_GRACE_MS, TOKEN_OTHERS_WINDOW_MS, TOKEN_SOLO_WINDOW_MS };

const ACTIVE_ROUND_STATUSES = ['countdown', 'playing', 'token_solo', 'token_others'];

// Called (within the same transaction as a card award) after any round
// that could push a player to the winning threshold. A single leader
// finishes the game (FR-040/042/043); a tie is left for the next
// startRound() call to resolve via a bonus round (FR-041).
async function checkForGameEnd(client: PoolClient, gameId: string): Promise<void> {
  const outcome = await checkForWinOrTie(client, gameId);
  if ('winnerUserId' in outcome) {
    await finishGame(client, gameId, outcome.winnerUserId);
  }
}

// Called once, right after a round's resolution has committed. Either the
// game is still active - in which case the next round-ready window arms
// itself automatically (see roundReadyWindow.ts) - or this round's
// checkForGameEnd() just finished the match, in which case the table
// starts its 60s auto-close countdown (see tableRestart.ts) instead.
async function afterRoundResolved(gameId: string): Promise<void> {
  const result = await pool.query(`SELECT status, table_id FROM game WHERE id = $1`, [gameId]);
  if (result.rowCount === 0) return;
  const { status, table_id: tableId } = result.rows[0];
  if (status === 'finished') {
    scheduleAutoClose(tableId);
  } else {
    await startReadyWindow(gameId);
  }
}

export interface RoundGuessResult {
  userId: string;
  submitted: boolean;
  correct: boolean;
}

interface StartRoundAuth {
  requesterId: string;
  requesterRole?: string;
  partyHost?: boolean;
}

async function runStartRound(gameId: string, sitOutUserIds: string[], auth?: StartRoundAuth) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const gameResult = await client.query(
      `SELECT id, table_id, table_session_id, status FROM game WHERE id = $1 FOR UPDATE`,
      [gameId],
    );
    if (gameResult.rowCount === 0) {
      throw new RoundEngineError('GAME_NOT_FOUND', 'game not found');
    }
    const game = gameResult.rows[0];
    if (game.status !== 'active') {
      throw new RoundEngineError('GAME_NOT_ACTIVE', 'game is not active');
    }

    // Manual/admin trigger (POST /games/:id/rounds) is owner-gated; the
    // self-service readiness trigger (POST /games/:id/ready, see
    // roundReady.ts) has no `auth` - it only ever fires once the readiness
    // condition itself is already satisfied for everyone (or the 30s window
    // elapsed), so there is no single "requester" to authorize.
    if (auth) {
      const tableResult = await client.query(`SELECT owner_user_id, party_token FROM game_table WHERE id = $1`, [
        game.table_id,
      ]);
      const table = tableResult.rows[0];
      if ((table.party_token && !auth.partyHost) || (table.owner_user_id !== auth.requesterId && auth.requesterRole !== 'admin')) {
        throw new RoundEngineError('FORBIDDEN', 'only the table admin can start a round');
      }
    }

    const activeRoundResult = await client.query(
      `SELECT id FROM round WHERE game_id = $1 AND status = ANY($2::text[]) LIMIT 1`,
      [gameId, ACTIVE_ROUND_STATUSES],
    );
    if ((activeRoundResult.rowCount ?? 0) > 0) {
      throw new RoundEngineError('ROUND_ALREADY_ACTIVE', 'a round is already in progress');
    }

    // FR-041: if the previous round left players tied at the winning card
    // count, this round is a Stichsong bonus round instead of a normal one.
    const outcome = await checkForWinOrTie(client, gameId);
    const isBonusRound = 'tiedUserIds' in outcome;

    const song = await selectSongForGame(client, gameId, game.table_session_id);

    const nextIndexResult = await client.query(
      `SELECT COALESCE(MAX(index_no), 0) + 1 AS next_index FROM round WHERE game_id = $1`,
      [gameId],
    );
    const indexNo = nextIndexResult.rows[0].next_index;

    const roundResult = await client.query(
      `INSERT INTO round (game_id, index_no, song_id, mode, status, started_at)
       VALUES ($1, $2, $3, $4, 'countdown', NOW())
       RETURNING id, index_no`,
      [gameId, indexNo, song.id, isBonusRound ? 'bonus' : 'normal'],
    );
    const round = roundResult.rows[0];

    // Per-round readiness (see roundReady.ts): whoever didn't ready up
    // within the 30s window sits this specific round out - excluded from
    // guessing/tokens and from the resolve-time participant list, see
    // submitGuess/claimToken/resolveRound.
    for (const userId of sitOutUserIds) {
      await client.query(
        `INSERT INTO round_sitout (round_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [round.id, userId],
      );
    }

    await client.query(
      `INSERT INTO session_song_history (table_session_id, song_ref_id, first_played_round_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (table_session_id, song_ref_id)
       DO UPDATE SET play_count = session_song_history.play_count + 1`,
      [game.table_session_id, song.id, round.id],
    );

    await client.query('COMMIT');
    void storeGameEvent({
      eventType: 'round_started',
      tableId: game.table_id,
      gameId,
      roundId: round.id,
      roundIndex: round.index_no,
      payload: {
        mode: isBonusRound ? 'bonus' : 'normal',
        songId: song.id,
        sitOutCount: sitOutUserIds.length,
        sitOutUserIds,
      },
    });
    await broadcastGame(gameId);

    if (isBonusRound) {
      scheduleBonusRoundTransitions(round.id, gameId);
    } else {
      scheduleRoundTransitions(round.id, gameId);
    }

    return {
      roundId: round.id as string,
      indexNo: round.index_no as number,
      status: 'countdown' as const,
      mode: isBonusRound ? ('bonus' as const) : ('normal' as const),
      songTitle: song.title,
      songDurationSec: song.durationSec,
      countdownSeconds: COUNTDOWN_MS / 1000,
      songWindowSeconds: isBonusRound ? BONUS_WINDOW_MS / 1000 : SONG_DURATION_MS / 1000,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Manual/admin override - unchanged from before the per-round readiness
// gate existed, kept for admin/testing use. The normal player-facing path
// is the self-service POST /games/:id/ready flow (roundReady.ts).
export async function startRound(gameId: string, requesterId: string, requesterRole?: string) {
  return runStartRound(gameId, [], { requesterId, requesterRole });
}

// System-triggered start once the per-round readiness condition is met
// (everyone ready, or the 30s window elapsed) - see roundReady.ts.
export async function startPartyRound(gameId: string, ownerUserId: string) {
  return runStartRound(gameId, [], { requesterId: ownerUserId, partyHost: true });
}

export async function startRoundAuto(gameId: string, sitOutUserIds: string[]) {
  return runStartRound(gameId, sitOutUserIds);
}

function scheduleRoundTransitions(roundId: string, gameId: string): void {
  setTimeout(() => {
    pool
      .query(`UPDATE round SET status = 'playing' WHERE id = $1 AND status = 'countdown'`, [roundId])
      .then((result) => {
        if ((result.rowCount ?? 0) > 0) {
          void storeGameEvent({ eventType: 'round_playing', gameId, roundId });
        }
        return broadcastGame(gameId);
      })
      .catch((err) => {
        console.error('failed to transition round to playing', err);
      });
  }, COUNTDOWN_MS);

  setTimeout(() => {
    resolveRound(roundId).catch((err) => {
      console.error('failed to resolve round', err);
    });
  }, COUNTDOWN_MS + SONG_DURATION_MS);
}

function scheduleBonusRoundTransitions(roundId: string, gameId: string): void {
  setTimeout(() => {
    pool
      .query(`UPDATE round SET status = 'playing' WHERE id = $1 AND status = 'countdown'`, [roundId])
      .then((result) => {
        if ((result.rowCount ?? 0) > 0) {
          void storeGameEvent({ eventType: 'round_playing', gameId, roundId, payload: { mode: 'bonus' } });
        }
        return broadcastGame(gameId);
      })
      .catch((err) => {
        console.error('failed to transition bonus round to playing', err);
      });
  }, COUNTDOWN_MS);

  setTimeout(() => {
    resolveBonusRound(roundId).catch((err) => {
      console.error('failed to resolve bonus round', err);
    });
  }, COUNTDOWN_MS + BONUS_WINDOW_MS);
}

async function assertNotSittingOut(roundId: string, userId: string): Promise<void> {
  const sitoutResult = await pool.query(
    `SELECT 1 FROM round_sitout WHERE round_id = $1 AND user_id = $2`,
    [roundId, userId],
  );
  if ((sitoutResult.rowCount ?? 0) > 0) {
    throw new RoundEngineError('SITTING_OUT', 'you did not ready up in time and are sitting this round out');
  }
}

interface AuthorizedRound {
  id: string;
  gameId: string;
  status: string;
  mode: string;
  songId: string;
  tableId: string;
}

// H-03: every user-facing round mutation (guess/bonus-guess/token-claim/
// token-submit) needs both of these, checked inside the same transaction
// as the mutation itself so a concurrent leave/rejoin can't create a
// window where the check and the write disagree:
//  1. roundId actually belongs to the gameId from the URL path - otherwise
//     a roundId from game A combined with a gameId from game B slips
//     through, since only roundId ever drove the actual mutation.
//  2. the requester currently holds an active *player* seat at that game's
//     table - otherwise any logged-in non-participant who learns/guesses a
//     roundId can claim tokens or submit guesses for someone else's game.
// FOR UPDATE OF r keeps the exact row-locking behavior every caller already
// relied on (only the round row, not the joined game row).
async function loadAuthorizedRound(
  client: PoolClient,
  gameId: string,
  roundId: string,
  userId: string,
): Promise<AuthorizedRound> {
  const result = await client.query(
    `SELECT r.id, r.game_id, r.status, r.mode, r.song_id, g.table_id
     FROM round r
     JOIN game g ON g.id = r.game_id
     WHERE r.id = $1
     FOR UPDATE OF r`,
    [roundId],
  );
  if (result.rowCount === 0 || result.rows[0].game_id !== gameId) {
    throw new RoundEngineError('ROUND_NOT_FOUND', 'round not found');
  }
  const round = result.rows[0];

  const seatResult = await client.query(
    `SELECT 1 FROM table_seat WHERE table_id = $1 AND user_id = $2 AND seat_type = 'player' AND left_at IS NULL`,
    [round.table_id, userId],
  );
  if (seatResult.rowCount === 0) {
    throw new RoundEngineError('FORBIDDEN', 'you are not an active player at this table');
  }

  return {
    id: round.id,
    gameId: round.game_id,
    status: round.status,
    mode: round.mode,
    songId: round.song_id,
    tableId: round.table_id,
  };
}

export async function submitGuess(
  gameId: string,
  roundId: string,
  userId: string,
  index: number | null,
  confirmed = false,
): Promise<{ accepted: true }> {
  // FOR UPDATE (matching resolveRound/submitBonusGuess/submitTokenGuess)
  // is not optional here: without a lock on the round row, a guess
  // submitted right as the song window ends could read status='playing'
  // here, then resolveRound's own FOR UPDATE could run to completion and
  // resolve the round *in between* that read and this function's own
  // INSERT below - landing a guess (and, if it happened to read as
  // correct against the timeline at insert time, a card) into an already-
  // resolved round with nobody re-checking it. Taking the same lock
  // serializes the two: whichever gets here first now genuinely finishes
  // first, and a too-late guess correctly gets rejected as ROUND_LOCKED
  // instead of silently racing resolution.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const round = await loadAuthorizedRound(client, gameId, roundId, userId);
    if (round.status !== 'playing') {
      throw new RoundEngineError('ROUND_LOCKED', 'round is not currently accepting guesses');
    }

    await assertNotSittingOut(roundId, userId);

    // FR-032: a token claim stops the song, which also ends normal
    // position-guessing for this round even during the brief tie-break
    // grace window before the round officially moves to token_solo.
    const claimResult = await client.query(`SELECT id FROM token_usage WHERE round_id = $1 LIMIT 1`, [roundId]);
    if ((claimResult.rowCount ?? 0) > 0) {
      throw new RoundEngineError('ROUND_LOCKED', 'a token was claimed for this round');
    }

    const existingGuess = await client.query(
      `SELECT id, confirmed_at FROM guess WHERE round_id = $1 AND user_id = $2 AND guess_type = 'position'
       ORDER BY submitted_at DESC LIMIT 1`,
      [roundId, userId],
    );
    if (existingGuess.rows[0]?.confirmed_at) {
      throw new RoundEngineError('ROUND_LOCKED', 'placement has already been confirmed');
    }
    if (index === null) {
      await client.query(
        `DELETE FROM guess WHERE round_id = $1 AND user_id = $2 AND guess_type = 'position' AND confirmed_at IS NULL`,
        [roundId, userId],
      );
      await client.query('COMMIT');
      return { accepted: true };
    }
    const timeline = await fetchTimeline(client, round.gameId, userId);
    if (!Number.isInteger(index) || index < 0 || index > timeline.length) {
      throw new RoundEngineError('INVALID_GUESS', 'index out of range for the current timeline');
    }
    if ((existingGuess.rowCount ?? 0) > 0) {
      await client.query(`UPDATE guess SET value_number = $1, confirmed_at = CASE WHEN $2 THEN NOW() ELSE NULL END WHERE id = $3`, [index, confirmed, existingGuess.rows[0].id]);
    } else {
      await client.query(
        `INSERT INTO guess (round_id, user_id, guess_type, value_number, confirmed_at) VALUES ($1, $2, 'position', $3, CASE WHEN $4 THEN NOW() ELSE NULL END)`,
        [roundId, userId, index, confirmed],
      );
    }

    await client.query('COMMIT');
    void storeGameEvent({
      eventType: 'guess_submitted',
      tableId: round.tableId,
      gameId: round.gameId,
      roundId,
      userId,
      payload: { guessType: 'position', index },
    });
    return { accepted: true };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function resolveRound(
  roundId: string,
): Promise<{ roundId: string; songYear: number; results: RoundGuessResult[] } | undefined> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const roundResult = await client.query(
      `SELECT id, game_id, song_id, status FROM round WHERE id = $1 FOR UPDATE`,
      [roundId],
    );
    if (roundResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return undefined;
    }
    const round = roundResult.rows[0];
    if (round.status !== 'playing') {
      // Already resolved (or aborted) - avoid double-processing on retry/race.
      await client.query('ROLLBACK');
      return undefined;
    }

    const songResult = await client.query(`SELECT year_value FROM song_ref WHERE id = $1`, [
      round.song_id,
    ]);
    const songYear = songResult.rows[0].year_value as number;

    const gameResult = await client.query(`SELECT table_id FROM game WHERE id = $1`, [round.game_id]);
    const tableId = gameResult.rows[0].table_id;

    const participantsResult = await client.query(
      `SELECT user_id FROM table_seat
       WHERE table_id = $1 AND seat_type = 'player' AND left_at IS NULL
         AND user_id NOT IN (SELECT user_id FROM round_sitout WHERE round_id = $2)`,
      [tableId, roundId],
    );

    const results: RoundGuessResult[] = [];
    for (const participant of participantsResult.rows) {
      const userId = participant.user_id as string;
      const guessResult = await client.query(
        `SELECT id, value_number FROM guess WHERE round_id = $1 AND user_id = $2
         ORDER BY submitted_at DESC LIMIT 1`,
        [roundId, userId],
      );

      if (guessResult.rowCount === 0) {
        results.push({ userId, submitted: false, correct: false });
        continue;
      }

      const guessId = guessResult.rows[0].id;
      const index = guessResult.rows[0].value_number as number;
      const timeline = await fetchTimeline(client, round.game_id, userId);
      const correct = isPlacementCorrect(timeline, index, songYear);

      await client.query(`UPDATE guess SET is_correct = $1 WHERE id = $2`, [correct, guessId]);

      if (correct) {
        await insertCardAndReindex(client, {
          gameId: round.game_id,
          userId,
          sourceRoundId: roundId,
          songYear,
          index,
        });
      }

      results.push({ userId, submitted: true, correct });
    }

    await client.query(`UPDATE round SET status = 'resolved', ended_at = NOW() WHERE id = $1`, [roundId]);

    await checkForGameEnd(client, round.game_id);

    await client.query('COMMIT');
    void storeGameEvent({
      eventType: 'round_resolved',
      tableId,
      gameId: round.game_id,
      roundId,
      payload: {
        mode: 'normal',
        songId: round.song_id,
        songYear,
        submittedCount: results.filter((r) => r.submitted).length,
        correctCount: results.filter((r) => r.correct).length,
        participantCount: participantsResult.rowCount ?? 0,
      },
    });
    await broadcastGame(round.game_id);
    // From round 2 onward, the next ready window opens automatically as
    // soon as this one resolves (no-ops if the match just ended) - keeps
    // play moving without everyone re-clicking ready after every reveal.
    await afterRoundResolved(round.game_id);
    return { roundId, songYear, results };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function submitBonusGuess(
  gameId: string,
  roundId: string,
  userId: string,
  year: number,
): Promise<{ correct: boolean }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const round = await loadAuthorizedRound(client, gameId, roundId, userId);

    if (round.mode !== 'bonus' || round.status !== 'playing') {
      throw new RoundEngineError('ROUND_LOCKED', 'no bonus guess window is open');
    }
    if (!Number.isInteger(year)) {
      throw new RoundEngineError('INVALID_GUESS', 'year must be an integer');
    }

    const tieResult = await checkForWinOrTie(client, round.gameId);
    if (!('tiedUserIds' in tieResult) || !tieResult.tiedUserIds.includes(userId)) {
      throw new RoundEngineError('TOKEN_NOT_AVAILABLE', 'you are not tied for the win in this round');
    }

    const existingAttemptResult = await client.query(
      `SELECT id FROM guess WHERE round_id = $1 AND user_id = $2 AND guess_type = 'exact_year'`,
      [roundId, userId],
    );
    if ((existingAttemptResult.rowCount ?? 0) > 0) {
      throw new RoundEngineError('TOKEN_ALREADY_USED', 'already attempted this bonus round');
    }

    const songResult = await client.query(`SELECT year_value FROM song_ref WHERE id = $1`, [
      round.songId,
    ]);
    const correct = year === (songResult.rows[0].year_value as number);

    await client.query(
      `INSERT INTO guess (round_id, user_id, guess_type, value_number, submitted_at, is_correct)
       VALUES ($1, $2, 'exact_year', $3, NOW(), $4)`,
      [roundId, userId, year, correct],
    );

    if (correct) {
      // An exact year can never be beaten by a later, merely-closer guess,
      // so the first exact guess wins the Stichsong (and the whole match)
      // outright - no reason to keep the song playing and make everyone
      // wait out the rest of the window once someone's proven they know
      // the year. Nobody's tied-at-10 timeline needs another card, so this
      // goes straight to finishGame rather than through insertCardAndReindex.
      await client.query(`UPDATE round SET status = 'resolved', ended_at = NOW() WHERE id = $1`, [roundId]);
      await finishGame(client, round.gameId, userId);
      await client.query('COMMIT');
      void storeGameEvent({
        eventType: 'bonus_guess_exact_match',
        tableId: round.tableId,
        gameId: round.gameId,
        roundId,
        userId,
        payload: { year },
      });
      await broadcastGame(round.gameId);
      await afterRoundResolved(round.gameId);
      return { correct: true };
    }

    // Not exact - just record it and let the round keep running. Whether
    // this guess ends up winning depends on how close everyone else gets,
    // which can't be known until the window closes (see resolveBonusRound).
    await client.query('COMMIT');
    void storeGameEvent({
      eventType: 'bonus_guess_submitted',
      tableId: round.tableId,
      gameId: round.gameId,
      roundId,
      userId,
      payload: { year, correct },
    });
    await broadcastGame(round.gameId);
    return { correct };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function resolveBonusRound(roundId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const roundResult = await client.query(
      `SELECT id, game_id, song_id, status, mode FROM round WHERE id = $1 FOR UPDATE`,
      [roundId],
    );
    if (roundResult.rowCount === 0 || roundResult.rows[0].mode !== 'bonus' || roundResult.rows[0].status !== 'playing') {
      await client.query('ROLLBACK');
      return;
    }
    const round = roundResult.rows[0];

    const guessesResult = await client.query(
      `SELECT id, user_id, value_number, submitted_at FROM guess
       WHERE round_id = $1 AND guess_type = 'exact_year'
       ORDER BY submitted_at ASC`,
      [roundId],
    );

    if ((guessesResult.rowCount ?? 0) > 0) {
      const songResult = await client.query(`SELECT year_value FROM song_ref WHERE id = $1`, [
        round.song_id,
      ]);
      const songYear = songResult.rows[0].year_value as number;

      // Nobody has to be exact: whoever's guess is numerically closest to
      // the real year wins the Stichsong. Ties on distance are broken by
      // who submitted first (resolveClaimWinner's earliest-wins, near-
      // simultaneous-random-tiebreak logic - the same rule already used
      // for token claim races).
      const distances = guessesResult.rows.map((row) => Math.abs((row.value_number as number) - songYear));
      const minDistance = Math.min(...distances);
      const closest = guessesResult.rows.filter((_, i) => distances[i] === minDistance);

      const winner = resolveClaimWinner(
        closest.map((row) => ({
          id: row.id,
          claimedAtMs: new Date(row.submitted_at).getTime(),
        })),
      );
      const winnerUserId = closest.find((row) => row.id === winner.id).user_id;

      await client.query(`UPDATE round SET status = 'resolved', ended_at = NOW() WHERE id = $1`, [
        roundId,
      ]);
      await finishGame(client, round.game_id, winnerUserId);
      void storeGameEvent({
        eventType: 'bonus_round_winner_selected',
        gameId: round.game_id,
        roundId,
        userId: winnerUserId,
        payload: { songYear, submittedCount: guessesResult.rowCount ?? 0 },
      });
    } else {
      // Nobody submitted a guess at all - stays tied. The next POST
      // .../rounds call will detect the tie again and draw another Stichsong.
      await client.query(`UPDATE round SET status = 'resolved', ended_at = NOW() WHERE id = $1`, [
        roundId,
      ]);
    }

    await client.query('COMMIT');
    void storeGameEvent({
      eventType: 'round_resolved',
      gameId: round.game_id,
      roundId,
      payload: { mode: 'bonus', submittedCount: guessesResult.rowCount ?? 0 },
    });
    await broadcastGame(round.game_id);
    await afterRoundResolved(round.game_id);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function claimToken(
  gameId: string,
  roundId: string,
  userId: string,
): Promise<{ accepted: true; graceMs: number }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const round = await loadAuthorizedRound(client, gameId, roundId, userId);
    if (round.status !== 'playing') {
      throw new RoundEngineError('TOKEN_NOT_AVAILABLE', 'no token claim window is open');
    }

    // Token races are a head-to-head mechanic (claim first, then everyone
    // else gets a shot once the claimant misses - see resolveClaimRace/
    // submitTokenGuess below) that has no meaning with nobody else at the
    // table, so solo tables don't offer them at all.
    const soloResult = await client.query(`SELECT is_solo FROM game_table WHERE id = $1`, [round.tableId]);
    if (soloResult.rows[0]?.is_solo) {
      throw new RoundEngineError('TOKEN_NOT_AVAILABLE', 'token claims are disabled in solo mode');
    }

    await assertNotSittingOut(roundId, userId);

    const alreadyClaimedResult = await client.query(
      `SELECT id FROM token_usage WHERE round_id = $1 AND user_id = $2`,
      [roundId, userId],
    );
    if ((alreadyClaimedResult.rowCount ?? 0) > 0) {
      throw new RoundEngineError('TOKEN_ALREADY_USED', 'already claimed a token for this round');
    }

    const usedCountResult = await client.query(
      `SELECT COUNT(*)::int AS used FROM token_usage tu
       JOIN round r ON r.id = tu.round_id
       WHERE r.game_id = $1 AND tu.user_id = $2`,
      [round.gameId, userId],
    );
    if (usedCountResult.rows[0].used >= TOKENS_PER_PLAYER) {
      throw new RoundEngineError('TOKEN_ALREADY_USED', 'no tokens remaining this game');
    }

    const existingClaimsResult = await client.query(
      `SELECT id FROM token_usage WHERE round_id = $1 LIMIT 1`,
      [roundId],
    );
    const isFirstClaim = (existingClaimsResult.rowCount ?? 0) === 0;

    await client.query(
      `INSERT INTO token_usage (round_id, user_id, claimed_at) VALUES ($1, $2, NOW())`,
      [roundId, userId],
    );

    await client.query('COMMIT');
    void storeGameEvent({
      eventType: 'token_claimed',
      tableId: round.tableId,
      gameId: round.gameId,
      roundId,
      userId,
      payload: { isFirstClaim, graceMs: TOKEN_CLAIM_GRACE_MS },
    });
    await broadcastGame(round.gameId);

    if (isFirstClaim) {
      setTimeout(() => {
        resolveClaimRace(roundId).catch((err) => {
          console.error('failed to resolve token claim race', err);
        });
      }, TOKEN_CLAIM_GRACE_MS);
    }

    return { accepted: true, graceMs: TOKEN_CLAIM_GRACE_MS };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function resolveClaimRace(roundId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const roundResult = await client.query(`SELECT id, game_id, status FROM round WHERE id = $1 FOR UPDATE`, [
      roundId,
    ]);
    if (roundResult.rowCount === 0 || roundResult.rows[0].status !== 'playing') {
      await client.query('ROLLBACK');
      return;
    }
    const round = roundResult.rows[0];

    const claimsResult = await client.query(
      `SELECT id, user_id, claimed_at FROM token_usage WHERE round_id = $1 AND resolved_at IS NULL`,
      [roundId],
    );
    if (claimsResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return;
    }

    const winner = resolveClaimWinner(
      claimsResult.rows.map((row) => ({ id: row.id, claimedAtMs: new Date(row.claimed_at).getTime() })),
    );

    const loserIds = claimsResult.rows.map((row) => row.id).filter((id) => id !== winner.id);
    if (loserIds.length > 0) {
      await client.query(
        `UPDATE token_usage SET resolved_at = NOW(), result = 'race_lost' WHERE id = ANY($1::uuid[])`,
        [loserIds],
      );
    }

    await client.query(`UPDATE round SET status = 'token_solo', mode = 'token' WHERE id = $1`, [roundId]);

    await client.query('COMMIT');
    void storeGameEvent({
      eventType: 'token_claim_race_resolved',
      gameId: round.game_id,
      roundId,
      userId: claimsResult.rows.find((row) => row.id === winner.id)?.user_id ?? null,
      payload: { claimCount: claimsResult.rowCount ?? 0, loserCount: loserIds.length },
    });
    await broadcastGame(round.game_id);

    setTimeout(() => {
      resolveSoloTimeout(roundId).catch((err) => {
        console.error('failed to resolve token solo timeout', err);
      });
    }, TOKEN_SOLO_WINDOW_MS);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function resolveSoloTimeout(roundId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const roundResult = await client.query(`SELECT id, game_id, status FROM round WHERE id = $1 FOR UPDATE`, [
      roundId,
    ]);
    if (roundResult.rowCount === 0 || roundResult.rows[0].status !== 'token_solo') {
      // Winner already submitted (or something else moved the round on).
      await client.query('ROLLBACK');
      return;
    }
    const round = roundResult.rows[0];

    await client.query(
      `UPDATE token_usage SET resolved_at = NOW(), result = 'solo_timeout'
       WHERE round_id = $1 AND resolved_at IS NULL`,
      [roundId],
    );
    await client.query(`UPDATE round SET status = 'resolved', ended_at = NOW() WHERE id = $1`, [roundId]);

    await client.query('COMMIT');
    void storeGameEvent({
      eventType: 'round_resolved',
      gameId: round.game_id,
      roundId,
      payload: { mode: 'token', reason: 'solo_timeout' },
    });
    await broadcastGame(round.game_id);
    await afterRoundResolved(round.game_id);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function submitTokenGuess(
  gameId: string,
  roundId: string,
  userId: string,
  year: number,
): Promise<{ correct: boolean }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const round = await loadAuthorizedRound(client, gameId, roundId, userId);

    if (!['token_solo', 'token_others'].includes(round.status)) {
      throw new RoundEngineError('ROUND_LOCKED', 'no token guess window is open');
    }
    if (!Number.isInteger(year)) {
      throw new RoundEngineError('INVALID_GUESS', 'year must be an integer');
    }

    const songResult = await client.query(`SELECT year_value FROM song_ref WHERE id = $1`, [
      round.songId,
    ]);
    const songYear = songResult.rows[0].year_value as number;
    const correct = year === songYear;

    if (round.status === 'token_solo') {
      const winnerClaimResult = await client.query(
        `SELECT id FROM token_usage WHERE round_id = $1 AND user_id = $2 AND resolved_at IS NULL`,
        [roundId, userId],
      );
      if (winnerClaimResult.rowCount === 0) {
        throw new RoundEngineError('TOKEN_NOT_AVAILABLE', 'it is not your solo turn');
      }

      await client.query(
        `UPDATE token_usage SET resolved_at = NOW(), result = $1 WHERE id = $2`,
        [correct ? 'solo_correct' : 'solo_wrong', winnerClaimResult.rows[0].id],
      );
      await client.query(
        `INSERT INTO guess (round_id, user_id, guess_type, value_number, submitted_at, is_correct)
         VALUES ($1, $2, 'exact_year', $3, NOW(), $4)`,
        [roundId, userId, year, correct],
      );

      if (correct) {
        const timeline = await fetchTimeline(client, round.gameId, userId);
        await insertCardAndReindex(client, {
          gameId: round.gameId,
          userId,
          sourceRoundId: roundId,
          songYear,
          index: findSortedInsertIndex(timeline, songYear),
          specialType: 'token_win',
        });
        await client.query(`UPDATE round SET status = 'resolved', ended_at = NOW() WHERE id = $1`, [
          roundId,
        ]);
        await checkForGameEnd(client, round.gameId);
        await client.query('COMMIT');
        void storeGameEvent({
          eventType: 'token_guess_correct',
          tableId: round.tableId,
          gameId: round.gameId,
          roundId,
          userId,
          payload: { phase: 'solo', year },
        });
        await broadcastGame(round.gameId);
        await afterRoundResolved(round.gameId);
        return { correct: true };
      }

      // FR-034: a wrong solo guess opens a 10s window for opponents.
      await client.query(`UPDATE round SET status = 'token_others' WHERE id = $1`, [roundId]);
      await client.query('COMMIT');
      void storeGameEvent({
        eventType: 'token_guess_wrong',
        tableId: round.tableId,
        gameId: round.gameId,
        roundId,
        userId,
        payload: { phase: 'solo', year },
      });
      await broadcastGame(round.gameId);

      setTimeout(() => {
        resolveOthersWindow(roundId).catch((err) => {
          console.error('failed to resolve token others window', err);
        });
      }, TOKEN_OTHERS_WINDOW_MS);

      return { correct: false };
    }

    // status === 'token_others': any active opponent gets a single attempt.
    const originalWinnerResult = await client.query(
      `SELECT user_id FROM token_usage WHERE round_id = $1 AND result IN ('solo_wrong') LIMIT 1`,
      [roundId],
    );
    if (originalWinnerResult.rowCount === 0) {
      throw new RoundEngineError('ROUND_LOCKED', 'token round is not open for opponents');
    }
    if (originalWinnerResult.rows[0].user_id === userId) {
      throw new RoundEngineError('TOKEN_NOT_AVAILABLE', 'the solo claimant does not get a second attempt');
    }

    const existingAttemptResult = await client.query(
      `SELECT id FROM guess WHERE round_id = $1 AND user_id = $2 AND guess_type = 'exact_year'`,
      [roundId, userId],
    );
    if ((existingAttemptResult.rowCount ?? 0) > 0) {
      throw new RoundEngineError('TOKEN_ALREADY_USED', 'already attempted this round');
    }

    await client.query(
      `INSERT INTO guess (round_id, user_id, guess_type, value_number, submitted_at, is_correct)
       VALUES ($1, $2, 'exact_year', $3, NOW(), $4)`,
      [roundId, userId, year, correct],
    );

    await client.query('COMMIT');
    void storeGameEvent({
      eventType: 'token_guess_submitted',
      tableId: round.tableId,
      gameId: round.gameId,
      roundId,
      userId,
      payload: { phase: 'others', year, correct },
    });
    await broadcastGame(round.gameId);
    return { correct };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function resolveOthersWindow(roundId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const roundResult = await client.query(
      `SELECT id, game_id, song_id, status FROM round WHERE id = $1 FOR UPDATE`,
      [roundId],
    );
    if (roundResult.rowCount === 0 || roundResult.rows[0].status !== 'token_others') {
      await client.query('ROLLBACK');
      return;
    }
    const round = roundResult.rows[0];

    const songResult = await client.query(`SELECT year_value FROM song_ref WHERE id = $1`, [
      round.song_id,
    ]);
    const songYear = songResult.rows[0].year_value as number;

    const correctGuessesResult = await client.query(
      `SELECT id, user_id, submitted_at FROM guess
       WHERE round_id = $1 AND guess_type = 'exact_year' AND is_correct = TRUE
       ORDER BY submitted_at ASC`,
      [roundId],
    );

    if ((correctGuessesResult.rowCount ?? 0) > 0) {
      const winner = resolveClaimWinner(
        correctGuessesResult.rows.map((row) => ({
          id: row.id,
          claimedAtMs: new Date(row.submitted_at).getTime(),
        })),
      );
      const winnerUserId = correctGuessesResult.rows.find((row) => row.id === winner.id).user_id;

      const timeline = await fetchTimeline(client, round.game_id, winnerUserId);
      await insertCardAndReindex(client, {
        gameId: round.game_id,
        userId: winnerUserId,
        sourceRoundId: roundId,
        songYear,
        index: findSortedInsertIndex(timeline, songYear),
        specialType: 'token_win',
      });
    }

    await client.query(`UPDATE round SET status = 'resolved', ended_at = NOW() WHERE id = $1`, [roundId]);

    await checkForGameEnd(client, round.game_id);

    await client.query('COMMIT');
    void storeGameEvent({
      eventType: 'round_resolved',
      gameId: round.game_id,
      roundId,
      payload: { mode: 'token', reason: 'others_window_closed', correctGuessCount: correctGuessesResult.rowCount ?? 0 },
    });
    await broadcastGame(round.game_id);
    await afterRoundResolved(round.game_id);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
