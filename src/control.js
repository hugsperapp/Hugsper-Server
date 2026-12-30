import { createInterface } from "node:readline";

/**
 * Questions of the tray app, which started this server, on the pipe between the two. One line of JSON each way.
 * Nothing on the network can reach this.
 */
export function answerQuestions(input, output, answers) {
  createInterface({ input }).on("line", async (line) => {
    let asked;
    try { asked = JSON.parse(line); } catch { return; }
    if (!Object.hasOwn(answers, asked?.ask)) return;
    let data = null;
    try { data = await answers[asked.ask](asked); } catch (error) { console.error("The dashboard could not be read:", error.code ?? error.name); }
    output(`@answer ${JSON.stringify({ id: asked.id, data })}`);
  });
}
