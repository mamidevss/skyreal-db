import { randomUUID } from "node:crypto";
import { aggregator } from "../query/aggregate.js";
import { filter } from "../query/filter.js";
import { Query, queryOptions } from "../query/options.js";
import { updater } from "../query/update.js";
import { candidates } from "../index/indexes.js";
import { documentId } from "../storage/frame.js";
import { check, copy, equal, fieldPath, get, integer, keyOf, list, object, own } from "../utils/value.js";

const queryCopy = value => copy(value, { regex: true });
const acceptedBulk = new Set(["create", "insertOne", "insertMany", "updateOne", "updateMany", "deleteOne", "deleteMany"]);

export class Model {
  #access;
  #schema;
  constructor(name, access, schema) {
    Object.defineProperty(this, "name", { value: name, enumerable: true });
    this.#access = access;
    this.#schema = schema;
  }

  #read(run) { return this.#access.read(this.name, run); }
  #write(run) { return this.#access.write(this.name, run); }

  #newDocument(input) {
    const document = copy(object(input));
    if (!own(document, "_id")) document._id = randomUUID();
    documentId(document._id);
    return this.#schema()?.parse(document) ?? document;
  }

  #insert(collection, inputs) {
    return list(inputs).map(input => {
      const document = this.#newDocument(input);
      check(!collection.documents.has(document._id), "Duplicate document ID", "DUPLICATE_KEY");
      collection.documents.set(document._id, document);
      return copy(document);
    });
  }

  #matched(collection, query) {
    const test = filter(query);
    return Array.from(candidates(collection, query)).filter(test);
  }

  async create(document) { return (await this.insertMany([document]))[0]; }
  async insertMany(documents) {
    const input = copy(documents);
    return this.#write(collection => this.#insert(collection, input));
  }

  #find(query, options, single) {
    return new Query(settings => {
      const { sort, skip, limit, select } = queryOptions(settings);
      return this.#read(collection => {
        const rows = this.#matched(collection, query);
        if (sort) rows.sort(sort);
        const result = rows.slice(skip, skip + (single ? Math.min(1, limit) : limit)).map(select);
        return single ? result[0] ?? null : result;
      });
    }, options);
  }

  find(query = {}, options = {}) { return this.#find(queryCopy(query), copy(options), false); }
  findOne(query = {}, options = {}) { return this.#find(queryCopy(query), copy(options), true); }
  findById(id, options = {}) { return this.findOne({ _id: documentId(id) }, options); }

  #update(collection, query, apply, multiple, returnDocument) {
    const rows = this.#matched(collection, query);
    const selected = multiple ? rows : rows.slice(0, 1);
    let matchedCount = 0;
    let modifiedCount = 0;
    let returned = null;
    for (const original of selected) {
      let document = apply(original);
      document = this.#schema()?.parse(document, { defaults: false }) ?? copy(document);
      matchedCount++;
      if (!equal(document, original)) {
        collection.documents.set(original._id, document);
        modifiedCount++;
      }
      returned = returnDocument === "before" ? original : document;
    }
    return returnDocument ? copy(returned) : { matchedCount, modifiedCount };
  }

  async #updateVia(query, update, multiple, returnDocument) {
    const criteria = queryCopy(query);
    const apply = updater(queryCopy(update));
    return this.#write(collection => this.#update(collection, criteria, apply, multiple, returnDocument));
  }

  async updateOne(query, update) { return this.#updateVia(query, update, false); }
  async updateMany(query, update) { return this.#updateVia(query, update, true); }
  async findOneAndUpdate(query, update, options = {}) {
    const { returnDocument = "after" } = object(options);
    check(returnDocument === "before" || returnDocument === "after", "Invalid returnDocument");
    return this.#updateVia(query, update, false, returnDocument);
  }

  #delete(collection, query, multiple, returnDocument) {
    const rows = this.#matched(collection, query);
    const selected = multiple ? rows : rows.slice(0, 1);
    for (const document of selected) collection.documents.delete(document._id);
    return returnDocument ? copy(selected[0] ?? null) : { deletedCount: selected.length };
  }

  async #deleteVia(query, multiple, returnDocument) {
    const criteria = queryCopy(query);
    return this.#write(collection => this.#delete(collection, criteria, multiple, returnDocument));
  }

  async deleteOne(query) { return this.#deleteVia(query, false, false); }
  async deleteMany(query) { return this.#deleteVia(query, true, false); }
  async findOneAndDelete(query) { return this.#deleteVia(query, false, true); }

  async countDocuments(query = {}) {
    const criteria = queryCopy(query);
    return this.#read(collection => this.#matched(collection, criteria).length);
  }

  async exists(query = {}) { return (await this.findOne(query, { select: { _id: 1 } })) !== null; }

  async distinct(field, query = {}) {
    fieldPath(field);
    const criteria = queryCopy(query);
    return this.#read(collection => {
      const values = new Map();
      for (const document of this.#matched(collection, criteria)) {
        const fieldValue = get(document, field);
        if (fieldValue === undefined) continue;
        for (const value of Array.isArray(fieldValue) ? fieldValue : [fieldValue]) values.set(keyOf(value), value);
      }
      return Array.from(values.values(), value => copy(value));
    });
  }

  async paginate(query = {}, options = {}) {
    const criteria = queryCopy(query);
    const { page = 1, pageSize = 20, ...settings } = copy(object(options));
    integer(page, 1);
    integer(pageSize, 1, 10000);
    check(!own(settings, "skip") && !own(settings, "limit"), "Pagination uses page and pageSize");
    const { sort, select, skip } = queryOptions({ ...settings, skip: integer((page - 1) * pageSize) });
    return this.#read(collection => {
      const rows = this.#matched(collection, criteria);
      if (sort) rows.sort(sort);
      return { items: rows.slice(skip, skip + pageSize).map(select), page, pageSize,
        total: rows.length, totalPages: Math.ceil(rows.length / pageSize) };
    });
  }

  async aggregate(pipeline) {
    const run = aggregator(queryCopy(pipeline));
    return this.#read(collection => run(Array.from(collection.documents.values())));
  }

  async bulkWrite(operations) {
    const batch = list(queryCopy(operations));
    return this.#write(collection => {
      const results = [];
      const counts = { insertedCount: 0, matchedCount: 0, modifiedCount: 0, deletedCount: 0 };
      for (const operation of batch) {
        const entries = Object.entries(object(operation));
        check(entries.length === 1 && acceptedBulk.has(entries[0][0]), "Invalid bulk operation");
        const [[kind, spec]] = entries;
        object(spec);
        if (kind === "insertOne" || kind === "create" || kind === "insertMany") {
          const inserted = this.#insert(collection, kind === "insertMany" ? spec.documents : [spec.document]);
          counts.insertedCount += inserted.length;
          results.push(inserted);
        } else if (kind === "updateOne" || kind === "updateMany") {
          const result = this.#update(collection, spec.filter, updater(spec.update), kind === "updateMany");
          counts.matchedCount += result.matchedCount;
          counts.modifiedCount += result.modifiedCount;
          results.push(result);
        } else {
          const result = this.#delete(collection, spec.filter, kind === "deleteMany", false);
          counts.deletedCount += result.deletedCount;
          results.push(result);
        }
        collection.indexes = new Map();
      }
      return { ...counts, results };
    });
  }

  async createIndex(field, options = {}) {
    const { unique = false } = object(options);
    fieldPath(field);
    check(field !== "_id" && typeof unique === "boolean", "Invalid index definition");
    return this.#write(collection => {
      const previous = collection.definitions.get(field);
      check(!previous || previous.unique === unique, "Index already exists with different options");
      collection.definitions.set(field, { unique });
      return { field, unique };
    });
  }

  async dropIndex(field) {
    fieldPath(field);
    check(field !== "_id", "Cannot drop the primary index");
    return this.#write(collection => collection.definitions.delete(field));
  }

  async listIndexes() {
    return this.#read(collection => [
      { field: "_id", unique: true },
      ...Array.from(collection.definitions, ([field, { unique }]) => ({ field, unique }))
    ]);
  }
}
