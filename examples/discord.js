import { Client, Events, GatewayIntentBits } from "discord.js";
import { SkyrealDB } from "skyreal-db";

const token = process.env.DISCORD_TOKEN;
if (!token) throw new Error("Set DISCORD_TOKEN before starting the bot.");
const db = new SkyrealDB({ path: "./data/discord" });
await db.connect();
db.model("members", { messages: { type: Number, required: true, min: 0 } });
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages] });

client.on(Events.MessageCreate, async message => {
  if (!message.guildId || message.author.bot) return;
  const id = message.guildId + ":" + message.author.id;
  try {
    await db.transaction(async tx => {
      const members = tx.model("members");
      if (await members.exists({ _id: id })) await members.updateOne({ _id: id }, { $inc: { messages: 1 } });
      else await members.create({ _id: id, messages: 1 });
    });
  } catch (error) {
    console.error(error);
  }
});
client.once(Events.ClientReady, ready => console.log("Logged in as " + ready.user.tag));
const stop = async () => { client.destroy(); await db.disconnect(); };
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try { await client.login(token); }
catch (error) { await stop(); throw error; }
