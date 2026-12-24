type Page = Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;

/**
 * Keeps something running only while the person can see the page. A forgotten
 * background tab that polls would keep a sleeping database awake, and on a
 * free plan its hours run out.
 *
 * `start` runs each time the page becomes visible and returns how to stop.
 * It is told whether the person came back, since what they see is then old.
 */
export function whileVisible(start: (cameBack: boolean) => () => void, page: Page = document): () => void {
  let stop: (() => void) | null = null;
  let cameBack = false;

  const update = () => {
    if (page.visibilityState === "visible") {
      stop ??= start(cameBack);
    } else {
      stop?.();
      stop = null;
      cameBack = true;
    }
  };
  update();
  page.addEventListener("visibilitychange", update);
  return () => {
    page.removeEventListener("visibilitychange", update);
    stop?.();
    stop = null;
  };
}
