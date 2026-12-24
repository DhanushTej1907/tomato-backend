// A small in-process event bus: one part of the app announces something, another reacts,
// and neither imports the other. In-process only: it does not cross to another server.
// Prompt 9 (live tracking) adds its events here.
import { EventEmitter } from 'node:events';

/** Every event and the arguments its listeners receive. */
interface AppEvents {
  /** A rider pinged after 75 s with no pings at all: dispatch wakes up (see dispatch/runner.ts). */
  ridersReturned: [];
}

// Node's EventEmitter, typed with the list above, so emitting a misspelled event or the
// wrong arguments is a compile error.
export const events = new EventEmitter<AppEvents>();
