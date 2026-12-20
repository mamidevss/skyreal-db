import { Mixed, Schema, SkyrealDB, SkyrealClient, SkyrealServer } from "skyreal-db";
import type { Stored } from "skyreal-db";

interface User { username: string; age: number }
declare const db: SkyrealDB;
const users = db.model<User>("users", new Schema({ username: String, age: Number, extra: Mixed }));
const user: Stored<User> = await users.create({ username: "Skyreal" });
const page = await users.paginate({ age: { $gte: 18 } }, { pageSize: 10 });
const name: string = page.items[0].username;
const projected: Partial<Stored<User>>[] = await users.find().select({ username: 1 });
const result: number = await db.transaction(async tx => tx.model<User>("users").countDocuments());
const client = new SkyrealClient({ url: "http://127.0.0.1:4000" });
const remote: Stored<User> | null = await client.model<User>("users").findById(user._id);
const server = new SkyrealServer(db);
void [name, projected, result, remote, server];
