import skyreal = require("skyreal-db");

const database = new skyreal.SkyrealDB({ path: "./data" });
const schema = new skyreal.Schema({ created: { type: Date, default: () => new Date() } });
const records = database.model<{ created: Date }>("records", schema);
const query: skyreal.Query<skyreal.Stored<{ created: Date }> | null, Partial<skyreal.Stored<{ created: Date }>> | null> = records.findOne();
void query;
