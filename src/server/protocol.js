export const protocol = "skyreal/1";
export const operations = Object.freeze({
  find: ["read", 0, 2],
  findOne: ["read", 0, 2],
  findById: ["read", 1, 2],
  countDocuments: ["read", 0, 1],
  exists: ["read", 0, 1],
  distinct: ["read", 1, 2],
  paginate: ["read", 0, 2],
  aggregate: ["read", 1, 1],
  listIndexes: ["read", 0, 0],
  create: ["write", 1, 1],
  insertMany: ["write", 1, 1],
  updateOne: ["write", 2, 2],
  updateMany: ["write", 2, 2],
  findOneAndUpdate: ["write", 2, 3],
  findOneAndDelete: ["write", 1, 1],
  deleteOne: ["write", 1, 1],
  deleteMany: ["write", 1, 1],
  bulkWrite: ["write", 1, 1],
  createIndex: ["admin", 1, 2],
  dropIndex: ["admin", 1, 1]
});
