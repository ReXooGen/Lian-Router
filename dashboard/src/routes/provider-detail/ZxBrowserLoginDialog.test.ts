import { expect, test } from "bun:test";
import { cancelZxLoginFlow } from "./ZxBrowserLoginDialog";

test("closes the dialog without waiting for remote flow cancellation", () => {
  let closed = false;
  let cancellationRequested = false;
  const pendingCancellation = new Promise<unknown>(() => {});

  cancelZxLoginFlow("flow-1", () => { closed = true; }, () => {
    cancellationRequested = true;
    return pendingCancellation;
  });

  expect(closed).toBe(true);
  expect(cancellationRequested).toBe(true);
});
