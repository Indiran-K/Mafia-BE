/**
 * What a transaction returns instead of throwing when it has just saved a
 * game as ABANDONED (decision record 2026-10-18 validation/errors/DTOs, Q7).
 * A throw inside the transaction would roll that save back, so the service
 * throws "Game was abandoned." only after the commit. Used by join and Begin.
 */
export enum LobbyExpiry {
  GAME_ABANDONED = "game_abandoned",
}

/**
 * The two successes of a night confirm. Every failure is thrown by the
 * service as an HttpException, so the controller only tells these apart.
 */
export enum SubmitNightActionStatus {
  RECORDED = "recorded", // 201
  // The exact same confirm again, e.g. a retry on a bad network (Q1). 200.
  ALREADY_RECORDED = "already_recorded",
}

/**
 * What asked endNight to end the night (2026-10-24 Q3, Q15). Each one checks
 * its own rule, so a call that's too early just answers NOT_YET.
 */
export enum EndNightMode {
  // After every confirm: ends only once every living night role has
  // confirmed. Town and the dead are never waited for.
  BY_CONFIRM = "by_confirm",
  // The night timer: ends only once the deadline has passed, so a timer that
  // fires early changes nothing.
  BY_TIMER = "by_timer",
}

/**
 * What endNight answers. Returned, not thrown: it runs after a confirm that
 * is already saved, and a throw would turn that saved confirm into an error
 * reply (2026-10-24 Q12).
 */
export enum EndNightStatus {
  // The night is still running and can't end yet: someone still has to
  // confirm, or the timer fired before the deadline.
  NOT_ENDED_YET = "not_ended_yet",
  // It isn't night: another request already ended it, or it never started.
  NOT_NIGHT = "not_night",
  // The night ended and the day has begun.
  DAY_STARTED = "day_started",
  // The night ended and the game is over (2026-10-24 Q11).
  GAME_OVER = "game_over",
}

/**
 * What the doctor is told about their night (2026-10-24 Q18). Two answers
 * only, one message each on the phone.
 */
export enum DoctorNightOutcome {
  // They protected the player the mafia attacked.
  SAVED = "saved",
  // Anything else: they protected someone the mafia didn't attack, they
  // didn't act, or the mafia attacked no one.
  NOT_SAVED = "not_saved",
}
