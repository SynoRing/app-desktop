// Mirrors ringsdk/ringsdk/errors.py.

export class RingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** No matching ring was found, or the user dismissed the device chooser. */
export class RingNotFound extends RingError {}

/** The link is down. Commands in flight are failed, never retried. */
export class RingDisconnected extends RingError {}

/** A reconnect reached a device with a different serial number. */
export class RingIdentityChanged extends RingError {}

/** Firmware and app speak different protocol versions. */
export class RingProtocolMismatch extends RingError {
  constructor(
    readonly app: number,
    readonly device: number,
  ) {
    super(`Protocol mismatch: app=${app}, device=${device}. Update the app or the firmware.`);
  }
}

/** The ring did not answer in time. */
export class RingTimeoutError extends RingError {}

/** The ring rejected a command. `status` is the wire AckStatus value. */
export class RingCommandError extends RingError {
  constructor(
    readonly status: number,
    readonly detail: string,
  ) {
    super(`Device rejected command (${status}): ${detail}`);
  }
}
