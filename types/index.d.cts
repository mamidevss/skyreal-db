import type { AddressInfo } from "node:net";
import type { ServerOptions as TLSOptions } from "node:https";

export type Value = string | number | boolean | null | Date | Value[] | { [key: string]: Value };
export type Document = Record<string, unknown>;
export type Stored<T extends object = Document> = T & { _id: string };
export type Filter<T extends object = Document> = {
  [K in keyof T]?: T[K] | Comparison<T[K]>;
} & {
  _id?: string | Comparison<string>;
  $or?: Filter<T>[];
  $and?: Filter<T>[];
  $nor?: Filter<T>[];
  [path: string]: unknown;
};
export interface Comparison<T = unknown> {
  $eq?: T;
  $ne?: T;
  $gt?: T;
  $gte?: T;
  $lt?: T;
  $lte?: T;
  $in?: unknown[];
  $nin?: unknown[];
  $exists?: boolean;
  $regex?: string | RegExp;
  $all?: unknown[];
  $elemMatch?: Filter | Comparison;
}
export type Update = Partial<Record<"$set" | "$unset" | "$inc" | "$mul" | "$push" | "$pull" |
  "$addToSet" | "$pop" | "$min" | "$max", Record<string, unknown>>>;
export type Sort = Record<string, 1 | -1>;
export type Select = Record<string, 0 | 1 | boolean>;
export interface QueryOptions { sort?: Sort; limit?: number; skip?: number; select?: Select }
export interface PageOptions { sort?: Sort; select?: Select; page?: number; pageSize?: number }
export interface Page<T> { items: T[]; page: number; pageSize: number; total: number; totalPages: number }
export interface UpdateResult { matchedCount: number; modifiedCount: number }
export interface DeleteResult { deletedCount: number }
export interface IndexDefinition { field: string; unique: boolean }
export type PipelineStage =
  | { $match: Filter } | { $sort: Sort } | { $skip: number } | { $limit: number }
  | { $project: Select } | { $count: string } | { $group: { _id: unknown; [key: string]: unknown } };
export type Insert<T extends object> = Partial<T> & { _id?: string };
export type BulkOperation<T extends object = Document> =
  | { insertOne: { document: Insert<T> } } | { create: { document: Insert<T> } }
  | { insertMany: { documents: Insert<T>[] } }
  | { updateOne: { filter: Filter<T>; update: Update } } | { updateMany: { filter: Filter<T>; update: Update } }
  | { deleteOne: { filter: Filter<T> } } | { deleteMany: { filter: Filter<T> } };
export interface BulkResult<T extends object> extends UpdateResult, DeleteResult {
  insertedCount: number;
  results: (Stored<T>[] | UpdateResult | DeleteResult)[];
}

export const Mixed: unique symbol;
export type SchemaType = StringConstructor | NumberConstructor | BooleanConstructor | ArrayConstructor |
  ObjectConstructor | DateConstructor | typeof Mixed | Schema | SchemaDefinition | [SchemaRule];
export interface FieldRule {
  type?: SchemaType;
  required?: boolean;
  default?: unknown;
  enum?: unknown[];
  min?: number | Date;
  max?: number | Date;
  minLength?: number;
  maxLength?: number;
  match?: RegExp | string;
  validate?: ((value: any) => boolean) | { validator: (value: any) => boolean; message?: string };
}
export type SchemaRule = SchemaType | FieldRule;
export interface SchemaDefinition { [field: string]: SchemaRule }
export class Schema {
  static readonly Mixed: typeof Mixed;
  constructor(fields?: SchemaDefinition);
  parse<T extends object>(document: T, options?: { defaults?: boolean; prefix?: string }): T;
}

export class Query<T, Projected = T> implements PromiseLike<T> {
  constructor(execute: (options: QueryOptions) => T | PromiseLike<T>, options?: QueryOptions);
  sort(spec: Sort): Query<T, Projected>;
  limit(count: number): Query<T, Projected>;
  skip(count: number): Query<T, Projected>;
  select(spec: Select): Query<Projected, Projected>;
  exec(): Promise<T>;
  then<A = T, B = never>(fulfilled?: ((value: T) => A | PromiseLike<A>) | null,
    rejected?: ((reason: unknown) => B | PromiseLike<B>) | null): Promise<A | B>;
  catch<R = never>(rejected?: ((reason: unknown) => R | PromiseLike<R>) | null): Promise<T | R>;
  finally(settle?: (() => void) | null): Promise<T>;
}

export interface Collection<T extends object = Document> {
  readonly name: string;
  create(document: Insert<T>): Promise<Stored<T>>;
  insertMany(documents: Insert<T>[]): Promise<Stored<T>[]>;
  find(filter?: Filter<T>, options?: QueryOptions & { select?: undefined }): Query<Stored<T>[], Partial<Stored<T>>[]>;
  find(filter: Filter<T>, options: QueryOptions): Query<Partial<Stored<T>>[]>;
  findOne(filter?: Filter<T>, options?: QueryOptions & { select?: undefined }): Query<Stored<T> | null, Partial<Stored<T>> | null>;
  findOne(filter: Filter<T>, options: QueryOptions): Query<Partial<Stored<T>> | null>;
  findById(id: string, options?: QueryOptions & { select?: undefined }): Query<Stored<T> | null, Partial<Stored<T>> | null>;
  findById(id: string, options: QueryOptions): Query<Partial<Stored<T>> | null>;
  findOneAndUpdate(filter: Filter<T>, update: Update, options?: { returnDocument?: "before" | "after" }): Promise<Stored<T> | null>;
  findOneAndDelete(filter: Filter<T>): Promise<Stored<T> | null>;
  updateOne(filter: Filter<T>, update: Update): Promise<UpdateResult>;
  updateMany(filter: Filter<T>, update: Update): Promise<UpdateResult>;
  deleteOne(filter: Filter<T>): Promise<DeleteResult>;
  deleteMany(filter: Filter<T>): Promise<DeleteResult>;
  countDocuments(filter?: Filter<T>): Promise<number>;
  exists(filter?: Filter<T>): Promise<boolean>;
  distinct(field: string, filter?: Filter<T>): Promise<Value[]>;
  paginate(filter?: Filter<T>, options?: PageOptions & { select?: undefined }): Promise<Page<Stored<T>>>;
  paginate(filter: Filter<T>, options: PageOptions): Promise<Page<Partial<Stored<T>>>>;
  aggregate<R extends object = Document>(pipeline: PipelineStage[]): Promise<R[]>;
  bulkWrite(operations: BulkOperation<T>[]): Promise<BulkResult<T>>;
  createIndex(field: string, options?: { unique?: boolean }): Promise<IndexDefinition>;
  dropIndex(field: string): Promise<boolean>;
  listIndexes(): Promise<IndexDefinition[]>;
}

export interface Model<T extends object = Document> extends Collection<T> {}
export class Model<T extends object = Document> { private constructor(); }
export interface Transaction {
  model<T extends object = Document>(name: string): Model<T>;
  collection<T extends object = Document>(name: string): Model<T>;
}

export class SkyrealDB {
  readonly path: string;
  readonly connected: boolean;
  constructor(options: { path: string });
  connect(): Promise<this>;
  disconnect(): Promise<void>;
  model<T extends object = Document>(name: string, schema?: Schema | SchemaDefinition): Model<T>;
  collection<T extends object = Document>(name: string): Model<T>;
  listCollections(): Promise<string[]>;
  sync(): Promise<void>;
  transaction<T>(callback: (transaction: Transaction) => T | PromiseLike<T>): Promise<T>;
  backup(destination: string): Promise<{ path: string; revision: number }>;
  restore(source: string): Promise<{ collections: number; revision: number }>;
}

export interface Token {
  token: string;
  permissions: ("read" | "write" | "admin")[];
  collections?: string[];
}
export interface ServerSettings {
  host?: string;
  port?: number;
  tls?: TLSOptions;
  tokens?: Token[];
  allowAnonymous?: boolean;
  rateLimit?: { windowMs?: number; max?: number; peers?: number };
  maxBodyBytes?: number;
  maxResponseBytes?: number;
  maxConcurrent?: number;
}
export class SkyrealServer {
  constructor(db: SkyrealDB, options?: ServerSettings);
  readonly address: AddressInfo | null;
  start(): Promise<AddressInfo>;
  stop(): Promise<void>;
}
export class SkyrealClient {
  constructor(options: { url: string; token?: string; timeoutMs?: number });
  health(): Promise<{ status: "ok" | "unavailable" }>;
  model<T extends object = Document>(name: string): Collection<T>;
  collection<T extends object = Document>(name: string): Collection<T>;
}
export class SkyrealError extends Error {
  constructor(code: string, message: string, options?: ErrorOptions);
  readonly code: string;
}
