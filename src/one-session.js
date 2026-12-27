// The server runs one pi per session and reserves that session. A move to another session would break both.
// The server cancels each dialog and names its title in a warning, so the caller learns of the refusal.
export default (pi) => {
  const refuse = (_event, ctx) => {
    // Not awaited: at the start, pi waits for this handler before it reads the answer from stdin.
    void ctx.ui.confirm("pi_run refused to leave this session", "");
    return { cancel: true };
  };
  pi.on("session_before_switch", refuse);
  pi.on("session_before_fork", refuse);
};
