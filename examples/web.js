import { createServer } from "node:http";
import { SkyrealDB } from "skyreal-db";

const db = new SkyrealDB({ path: "./data/web" });
await db.connect();
const posts = db.model("posts", { title: { type: String, required: true } });
if (!await posts.exists()) await posts.create({ title: "Hello from skyreal-db" });

const server = createServer(async (request, response) => {
  const headers = { "Content-Type": "application/json; charset=utf-8", "X-Content-Type-Options": "nosniff" };
  if (request.method !== "GET" || request.url !== "/posts") {
    response.writeHead(404, headers).end(JSON.stringify({ error: "Not found" }));
    return;
  }
  try {
    const output = await posts.find().limit(100);
    response.writeHead(200, headers).end(JSON.stringify(output));
  } catch {
    response.writeHead(500, headers).end(JSON.stringify({ error: "Internal error" }));
  }
});
server.listen(3000, "127.0.0.1", () => console.log("http://127.0.0.1:3000/posts"));
const stop = () => server.close(() => { db.disconnect().catch(console.error); });
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
