import { createServer } from "node:net";

/**
 * A server on 127.0.0.1 that answers like SMTP. It offers AUTH (and not
 * STARTTLS), never answers the verb `stallOn`, and answers a verb in `replies`
 * with that line instead of "250 ok". Returns its state and port; the caller
 * points SMTP_HOST and SMTP_PORT at it.
 */
export async function smtpServer(t, { stallOn = null, replies = {} } = {}) {
  const state = { messages: 0, open: 0, closed: 0, stalled: false, verbs: [] };
  const sockets = new Set();
  const server = createServer((socket) => {
    state.open++;
    sockets.add(socket);
    socket.on("close", () => { state.closed++; });
    socket.on("error", () => {});
    let inData = false;
    let buffer = "";
    socket.write("220 test ESMTP\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      let end;
      while ((end = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (inData) {
          if (line === ".") { inData = false; state.messages++; socket.write(replies.MESSAGE ?? "250 2.0.0 queued as 1234\r\n"); }
          continue;
        }
        const verb = line.split(/[ :]/)[0].toUpperCase();
        state.verbs.push(verb);
        if (verb === stallOn) { state.stalled = true; continue; }
        if (replies[verb]) socket.write(`${replies[verb]}\r\n`);
        else if (verb === "EHLO") socket.write("250-test\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n");
        else if (verb === "HELO") socket.write("250 test\r\n");
        else if (verb === "AUTH") socket.write("235 2.7.0 ok\r\n");
        // Not offered in EHLO, and refused if asked, as a server without TLS does.
        else if (verb === "STARTTLS") socket.write("454 4.7.0 TLS not available\r\n");
        else if (verb === "DATA") { inData = true; socket.write("354 go on\r\n"); }
        else if (verb === "QUIT") socket.end("221 bye\r\n");
        else socket.write("250 ok\r\n");
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  // A connection a test left open must not hold the server (and the run) open.
  t.after(() => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(resolve); }));
  return { state, port: server.address().port };
}
