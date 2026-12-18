/**
 * A scripted stand-in for callClaude, for tools/test-investigate.js.
 *
 * investigate.js only loads this when NODE_ENV=test AND AWARE_TEST_FAKE_CLAUDE=1,
 * so it can never answer for the real model on a deployment. Everything else in
 * a test run is real: the agent loop from agent.js, the tool executors, the
 * meter, the correlator and the Discord edits.
 *
 * Behaviour is chosen by words in the task, so one server can exercise several
 * scripts:
 *   (default)   one batch of local tools, then a short report
 *   LONGREPORT  the report is long enough to need several Discord messages
 *   SLOW        never finishes on its own: a slow lookup every step (stop/timeout tests)
 *   EXPENSIVE   like SLOW, but every step bills a million input tokens (budget tests)
 *
 * Any turn whose newest user message asks for the write-up with "Do not call
 * any more tools" gets a report, which is how the time-limit wrap-up is tested.
 *
 * Every tool it calls answers without the network: search_tool_directory reads
 * the bundled directory, phone_lookup runs libphonenumber offline, and
 * request_manual_lookup is skipped by the server.
 */

function abortError() {
  const err = new Error("Stopped by you.");
  err.name = "AbortError";
  return err;
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(abortError()); }, { once: true });
  });
}

const textOf = m => typeof m.content === "string"
  ? m.content
  : (m.content || []).filter(b => b.type === "text").map(b => b.text).join("\n");

function longReport() {
  const paras = [];
  for (let i = 1; i <= 30; i++) {
    paras.push(`> Finding ${i}: example.org resolves and its record ${i} says something worth quoting at length. ` +
      `This paragraph is padding written so the report runs past Discord's limits and has to be split across ` +
      `several messages, which is the behaviour under test here.`);
  }
  return `**Findings**\n\n${paras.join("\n\n")}\n\n**Assessment** — scripted long report, end of text. LAST-LINE-MARKER`;
}

module.exports = function makeFakeClaude() {
  let calls = 0;
  return async function fakeClaude(apiKey, body, onEvent, signal) {
    calls++;
    const msgs = body.messages;
    const task = textOf(msgs[0]);
    const lastUser = [...msgs].reverse().find(m => m.role === "user");
    const wrapUp = /Do not call any more tools/.test(textOf(lastUser));
    const rounds = msgs.filter(m => m.role === "user" && Array.isArray(m.content) &&
      m.content.some(b => b.type === "tool_result")).length;
    const loops = /\b(SLOW|EXPENSIVE)\b/.test(task);

    await wait(loops ? 1200 : 150, signal);

    const usage = /\bEXPENSIVE\b/.test(task)
      ? { input_tokens: 1000000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
      : { input_tokens: 3000, output_tokens: 400, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

    const report = text => ({ stop_reason: "end_turn", usage, content: [{ type: "text", text }] });
    const tools = (...calls_) => ({
      stop_reason: "tool_use", usage,
      content: [
        { type: "text", text: "**Plan** — (fake) check the identifiers in the task with local tools." },
        ...calls_.map(([name, input], i) => ({ type: "tool_use", id: `fake_${calls}_${i}`, name, input }))
      ]
    });

    if (wrapUp) {
      return report("**Findings**\n\n> (fake wrap-up) The directory search returned candidate tools.\n\n" +
        "**Assessment** — written at the time limit from what was gathered. WRAPUP-MARKER");
    }
    if (loops) return tools(["search_tool_directory", { query: "whois domain", limit: 2 }]);
    if (rounds === 0) {
      return tools(
        ["search_tool_directory", { query: "whois domain", limit: 3 }],
        ["phone_lookup", { number: "+14155552671" }],
        ["request_manual_lookup", {
          tool_name: "Example Registry", url: "https://example.org/search?q=example(1)",
          what_to_copy: "The registrant name and date", why: "Confirms ownership"
        }]
      );
    }
    if (/\bLONGREPORT\b/.test(task)) return report(longReport());
    return report("**Findings**\n\n> +1 415-555-2671 is a valid US number (San Francisco area code).\n\n" +
      "**Assessment** — scripted report from tools/fake-claude.js. REPORT-MARKER");
  };
};
