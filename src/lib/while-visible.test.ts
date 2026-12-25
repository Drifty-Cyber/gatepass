import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { whileVisible } from "./while-visible";

class FakePage extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";
  show(state: DocumentVisibilityState) {
    this.visibilityState = state;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

const poller = (load: () => void) => (cameBack: boolean) => {
  if (cameBack) load();
  const timer = setInterval(load, 20_000);
  return () => clearInterval(timer);
};

describe("polling while visible", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("asks for nothing while hidden, and at once on return", () => {
    const page = new FakePage();
    const load = vi.fn();
    whileVisible(poller(load), page as unknown as Document);
    vi.advanceTimersByTime(60_000);
    expect(load).toHaveBeenCalledTimes(3);

    page.show("hidden");
    vi.advanceTimersByTime(3_600_000);
    expect(load).toHaveBeenCalledTimes(3);

    page.show("visible");
    expect(load).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(20_000);
    expect(load).toHaveBeenCalledTimes(5);
  });

  it("does not start in a tab opened in the background", () => {
    const page = new FakePage();
    page.visibilityState = "hidden";
    const load = vi.fn();
    whileVisible(poller(load), page as unknown as Document);
    vi.advanceTimersByTime(60_000);
    expect(load).not.toHaveBeenCalled();
    page.show("visible");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("runs once however many events arrive, and never after it is stopped", () => {
    const page = new FakePage();
    const load = vi.fn();
    const stop = whileVisible(poller(load), page as unknown as Document);
    page.show("visible");
    vi.advanceTimersByTime(20_000);
    expect(load).toHaveBeenCalledTimes(1);
    stop();
    page.show("hidden");
    page.show("visible");
    vi.advanceTimersByTime(60_000);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
