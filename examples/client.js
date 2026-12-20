import { SkyrealClient } from "skyreal-db";

const client = new SkyrealClient({
  url: process.env.SKYREAL_URL ?? "http://127.0.0.1:4000",
  token: process.env.SKYREAL_TOKEN
});
const users = client.collection("users");
const user = await users.create({ username: "Skyreal" });
console.log(await client.health(), await users.findById(user._id));
