// The database is the queue. A process only needs one pending wake-up per
// consumer, even if many requests commit while its previous batch is running.
export function coalescedWake(run: () => Promise<boolean>, reportFailure: () => void) {
  let busy = false;
  let again = false;
  return function wake() {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    setImmediate(async () => {
      again = false; // The upcoming read includes every move committed so far.
      try {
        if (await run()) again = true;
      } catch {
        reportFailure();
      } finally {
        busy = false;
        if (again) wake();
      }
    });
  };
}
