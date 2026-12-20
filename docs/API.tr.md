# Skyreal DB API dokümantasyonu

Bu kılavuz, gömülü veritabanını, koleksiyon metotlarını ve isteğe bağlı HTTP sunucusunu kapsar. Skyreal DB, Node.js 20 veya üzerini gerektirir.

## Veritabanına bağlan

Yerel dosya sisteminde uygulamaya ait bir dizin seç. Sorgulardan önce bağlantıyı aç ve uygulama kapanırken kapat.

~~~js
import { SkyrealDB } from "skyreal-db";

const db = new SkyrealDB({ path: "./data" });
await db.connect();

try {
  const users = db.collection("users");
  const user = await users.create({ name: "Ada", active: true });
  console.log(await users.findById(user._id));
} finally {
  await db.disconnect();
}
~~~

- `db.collection(name)`, aynı adla kayıtlı bir şema varsa onu kullanır. Şema kaydedilmemişse koleksiyonu şemasız açar.
- `db.model(name, definition)`, mevcut bağlantıda bir şema kaydeder. Şemaları uygulama açılışında kaydet.
- `db.listCollections()` kayıtlı koleksiyonları listeler. `db.sync()` bağlantıyı kapatmadan checkpoint alır.

## Şemalar ve belgeler

Belgeler sonlu sayılar, dizeler, boolean, null, diziler, düz nesneler ve Date değerleri kabul eder. Boş olmayan bir dize sağlamadığında `_id` için UUID üretilir. Var olan bir belgenin kimliği değiştirilemez. Şema dışında kalan alanlar korunur.

~~~js
import { Mixed, Schema } from "skyreal-db";

const account = new Schema({
  email: { type: String, required: true, minLength: 3 },
  score: { type: Number, min: 0, max: 100, validate: Number.isInteger },
  roles: { type: [String], default: () => ["member"] },
  profile: { country: { type: String, required: true } },
  settings: Mixed
});

const users = db.model("users", account);
~~~

- String, Number, Boolean, Array, Object, Date, iç içe Schema ve Mixed desteklenir. `[String]` gibi tek elemanlı bir tanımla dizi elemanları doğrulanır.
- Alan seçenekleri `required`, `default`, `enum`, `min`, `max`, `minLength`, `maxLength`, `match` ve `validate`.
- Varsayılan değerler ekleme sırasında uygulanır. Özel doğrulayıcı senkron çalışır ve geçerli değerler için true döndürür.

## Okuma ve filtreleme

`find`, `findOne` ve `findById` sorgularını await ile çalıştırabilirsin. `sort`, `skip`, `limit` ve `select` sorguya zincirlenebilir veya seçenek olarak geçilebilir. Her çalıştırma güncel durumu okur.

~~~js
const activeAdults = await users.find({
  active: true,
  age: { $gte: 18 },
  "profile.country": "TR"
}).sort({ age: -1 }).limit(20).select({ name: 1, age: 1, _id: 0 });
~~~

- Karşılaştırma operatörleri `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`. Aralık karşılaştırmaları uyumlu skaler veya Date değerleri arasında çalışır.
- `$in`, `$nin`, `$exists`, `$regex`, `$all` ve `$elemMatch` ile üyelik, alan varlığı, metin ve dizi koşulları kurabilirsin. `$regex` RE2 sözdizimini ve i, m, s, u bayraklarını destekler.
- `$or`, `$and` ve `$nor` mantıksal filtrelerdir. İç içe alanlara noktalı yollarla erişilir.
- `countDocuments(filter)` kayıt sayısını, `exists(filter)` boolean sonuç döndürür.
- `distinct(field, filter)` benzersiz değerleri döndürür ve dizi elemanlarını ayrı değerlendirir.
- `paginate(filter, options)` tek okumada items, page, pageSize, total ve totalPages döndürür. Sıralama için `1` veya `-1` kullan. Alanları dahil etmek için `1`, çıkarmak için `0` kullan.

## Yazma ve gruplama

~~~js
await users.updateOne({ _id: "ada" }, {
  $set: { active: true },
  $inc: { score: 1 },
  $addToSet: { roles: "reader" }
});

const summary = await users.aggregate([
  { $match: { active: true } },
  { $group: { _id: "$profile.country", total: { $sum: 1 } } },
  { $sort: { total: -1 } }
]);
~~~

- `create(document)` ve `insertMany(documents)` kaydedilen belgeleri döndürür.
- `updateOne` ve `updateMany`, matchedCount ve modifiedCount döndürür. `$set`, `$unset`, `$inc`, `$mul`, `$push`, `$pull`, `$addToSet`, `$pop`, `$min` ve `$max` desteklenir.
- `findOneAndUpdate` varsayılan olarak güncel belgeyi döndürür. Önceki sürüm için `{ returnDocument: "before" }` gönder. `deleteOne` ve `deleteMany` deletedCount, `findOneAndDelete` silinen belgeyi döndürür.
- `bulkWrite` işlemleri sıralı ve atomik uygular. Örnek biçim `{ updateOne: { filter: { _id: "a" }, update: { $inc: { score: 1 } } } }`. Benzersizlik son durumda denetlenir.
- Gruplama aşamaları `$match`, `$sort`, `$skip`, `$limit`, `$project`, `$group` ve `$count`. Biriktiriciler `$sum`, `$avg`, `$min`, `$max`, `$first`, `$last`, `$push` ve `$addToSet`.

## İndeks oluştur

~~~js
await users.createIndex("email", { unique: true });
const indexes = await users.listIndexes();
const user = await users.findOne({ email: "ada@example.com" });
~~~

Alan indeksi eşitlik sorgularını hızlandırır. Benzersiz indeks tekrarlanan alan değerlerini reddeder. Alanı taşımayan belgeler indekse eklenmez. Her koleksiyonun `_id` alanında otomatik birincil indeks vardır. Diğer indeksleri `dropIndex(field)` ile kaldırabilirsin. İndeks tanımları kalıcıdır ve bağlantı açıldığında bellek içi yapıları yeniden oluşturulur.

## İşlemler ve kurtarma

~~~js
await db.transaction(async tx => {
  const accounts = tx.collection("accounts");
  const balance = await accounts.updateOne(
    { _id: "ada", credits: { $gte: 1 } },
    { $inc: { credits: -1 } }
  );
  if (balance.matchedCount !== 1) throw new Error("Kredi yetersiz");

  await tx.collection("usage").create({ account: "ada", credits: 1 });
});
~~~

- Callback içinde `tx.collection()` veya `tx.model()` kullan ve adımları await et. Callback hata verirse tüm değişiklikler geri alınır.
- Süreç kilidi her veri dizini için tek aktif bağlantıya izin verir. Diğer süreçler HTTP sunucusundan bağlanabilir. Yerel dosya sistemi kullan.
- Okumalar bellekten yapılır. Yazılar sıraya alınır ve checksum içeren tam durumlu WAL yayımlanır. Checkpoint ve WAL kurtarması süreç çökmesi sonrası verileri açmaya yarar.
- Dosya içeriği yayımlanmadan önce senkronize edilir. Windows’ta elektrik kesintisi sonrası dizin metadata kalıcılığı dosya sistemine bağlıdır. İlgili yazımları toplu yaparak her kayıt için ayrı WAL yazımını azaltabilirsin.

## Yedekle ve geri yükle

~~~js
await db.backup("./backup.sky");
await db.restore("./backup.sky");
~~~

Yedek, aktif veri dizininin dışında bulunmalı ve üst dizini mevcut olmalıdır. Var olan bir yedeğin üzerine yazılmaz. Geri yükleme, yedeği doğrulayıp mevcut koleksiyonları atomik olarak değiştirir. Yedekleri ve veri dizinini işletim sistemi izinleriyle koru.

## HTTP API’sini kullan

Yerel geliştirmede loopback adresinde dinle. Diğer ağ arayüzleri için TLS ayarlarını ver. Server seçeneklerinde koleksiyon kapsamlı bir API tokenı tanımlayıp istemciye geçir.

~~~js
import { SkyrealClient, SkyrealServer } from "skyreal-db";

const token = process.env.SKYREAL_TOKEN;
const server = new SkyrealServer(db, {
  port: 4000,
  tokens: [{ token, permissions: ["read"], collections: ["users"] }]
});
await server.start();

try {
  const client = new SkyrealClient({ url: "http://127.0.0.1:4000", token });
  console.log(await client.collection("users").find().limit(10));
} finally {
  await server.stop();
}
~~~

- `GET /health` açık bir veritabanı için 200, veritabanına ulaşılamıyorsa 503 döndürür.
- `POST /v1/collections/<collection>/<method>` bir koleksiyon metodunu çağırır. `Authorization: Bearer <token>` başlığını ve `application/json` gövdesini gönder.
- Metot argümanlarını `args` dizisine yaz. Başarılı yanıt sonucu `data` alanında döndürür.
- Token izinleri read, write veya admin. İndeks yönetimi admin ister. Hız sınırı doğrudan bağlanan adres üzerinden çalışır.
- JavaScript istemcisi sürümlenmiş ağ kodlamasıyla Date ve RegExp taşır. Doğrudan JSON gönderirken `$regex` için dize desenleri kullanılabilir.

~~~json
{"args":[{"age":{"$gte":18}},{"limit":10}]}
~~~
