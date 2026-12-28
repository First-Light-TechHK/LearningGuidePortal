import assert from "node:assert/strict";
import { once } from "node:events";
import { Agent, createServer, get } from "node:http";
import test from "node:test";
import { holdConnection } from "../../scripts/access-log.cjs";

async function drained(closed) {
  let timer;
  try {
    await Promise.race([closed, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("completed keep-alive responses still hold server.close open")), 2000);
    })]);
  } finally { clearTimeout(timer); }
}

async function fixture(t) {
  const pending = new Map();
  const server = createServer((req, res) => {
    if (req.url === "/warm") return res.end("ready");
    pending.get(req.url)(res);
  });
  holdConnection(server);
  const agents = [];
  t.after(() => {
    for (const agent of agents) agent.destroy();
    if (server.listening) server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  assert.equal(server.keepAliveTimeout, 121000);
  const port = server.address().port;
  async function client() {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    agents.push(agent);
    function request(path) {
      const req = get({ host: "127.0.0.1", port, agent, path });
      const response = once(req, "response").then(async ([res]) => {
        let text = "";
        for await (const part of res) text += part;
        assert.equal(res.statusCode, 200);
        return text;
      });
      return { req, response };
    }
    const warm = request("/warm");
    assert.equal(await warm.response, "ready");
    const socket = warm.req.socket;
    const closed = once(socket, "close");
    return {
      socket, closed,
      async start(path) {
        const { promise, resolve } = Promise.withResolvers();
        pending.set(path, resolve);
        const { req, response } = request(path);
        const res = await promise;
        assert.equal(req.socket, socket, "the connection should be reused during normal service");
        return { res, response };
      }
    };
  }
  return { client, stop() {
    const closed = once(server, "close");
    server.close();
    return closed;
  } };
}

test("an already idle keep-alive connection does not delay server shutdown", { timeout: 5000 }, async t => {
  const { client, stop } = await fixture(t);
  const idle = await client();
  await drained(Promise.all([stop(), idle.closed]));
});

for (const order of [[0, 1], [1, 0]]) {
  test("shutdown drains reused connections without truncating another response, order " + order, { timeout: 5000 }, async t => {
    const { client, stop } = await fixture(t);
    const clients = await Promise.all([client(), client()]);
    const requests = await Promise.all(clients.map((c, i) => c.start("/" + i)));
    // Cover both an already streaming reply and one still waiting for its first byte.
    requests[0].res.write("first-");
    const stopped = stop();
    for (const i of order) {
      const { res, response } = requests[i];
      assert.equal(clients[i].socket.destroyed, false);
      res.end("complete");
      assert.equal(await response, i ? "complete" : "first-complete");
      await new Promise(resolve => setImmediate(resolve));
    }
    await drained(Promise.all([stopped, ...clients.map(c => c.closed)]));
  });
}
