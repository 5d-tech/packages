// Confirms keyboard exits in the terminal chat and its scene renderer.
export const QUIT_HINT = "Press Ctrl+C again to exit";

/** Arms the first press for two seconds. Other input or leaving the view resets it. */
export function quitConfirmation(showHint: (message: string) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reset = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    showHint("");
  };
  return {
    press() {
      if (timer !== undefined) {
        reset();
        return true;
      }
      timer = setTimeout(reset, 2000);
      showHint(QUIT_HINT);
      return false;
    },
    reset,
  };
}
