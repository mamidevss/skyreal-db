# skyreal-db

Node.js 20 ve üzeri için gömülü belge veritabanı. Koleksiyonlar uygulama sürecinde çalışır ve yerel diske kaydedilir. MIT lisansı altında dağıtılır.

## Yerel kullanım

~~~js
import { SkyrealDB } from "skyreal-db";

const db = new SkyrealDB({ path: "./database" });
await db.connect();
try {
  const User = db.model("users", {
    username: { type: String, required: true },
    age: { type: Number, default: 18 },
    premium: { type: Boolean, default: false }
  });

  await User.create({ username: "Skyreal", age: 20 });
  console.log(await User.find({ age: { $gte: 18 } }));
  await User.updateOne({ username: "Skyreal" }, { $set: { premium: true } });
} finally {
  await db.disconnect();
}
~~~

CommonJS için: const { SkyrealDB } = require("skyreal-db").

Başka bir yerel projeye eklemek için o projenin dizininde npm install <skyreal-db-dizini> çalıştırın. Dağıtım arşivini üretmek için npm pack kullanın.

## Sunucu ve istemci

Örnek sunucu varsayılan olarak 127.0.0.1:4000 adresine bağlanır. Aynı SKYREAL_TOKEN değeriyle iki ayrı terminalde node examples/server.js ve node examples/client.js çalıştırın. Şu komut rastgele bir token üretir:

~~~sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
~~~

~~~js
import { SkyrealClient, SkyrealServer } from "skyreal-db";

const token = process.env.SKYREAL_TOKEN;
const server = new SkyrealServer(db, {
  port: 4000,
  tokens: [{ token, permissions: ["read"], collections: ["users"] }]
});
await server.start();
const client = new SkyrealClient({ url: "http://127.0.0.1:4000", token });
console.log(await client.collection("users").find().limit(10));
await server.stop();
~~~

Yetkilendirme kapalı yerel geliştirme için sunucuda allowAnonymous: true kullanın. Bu seçenek sayısal loopback adresleriyle sınırlıdır. Diğer bind adreslerinde TLS anahtarı ve sertifikası tls ayarıyla verilir. Örnek sunucu SKYREAL_TLS_KEY ve SKYREAL_TLS_CERT ortam değişkenlerini kabul eder.

## Örnekler ve testler

- npm run example temel CRUD örneğini çalıştırır.
- node examples/schema.js, node examples/queries.js ve node examples/transactions.js yerel API örneklerini çalıştırır.
- node examples/discord.js, DISCORD_TOKEN ile Discord sunucularındaki mesajları kullanıcı bazında sayar.
- node examples/web.js, localhost:3000/posts adresinde örnek HTTP uygulamasını başlatır.
- npm test disk, çökme kurtarması, işlemler, CommonJS ve HTTP testlerini çalıştırır.
- npm run typecheck ESM ve CommonJS TypeScript bildirimlerini kontrol eder.
- npm run benchmark -- 10000 toplu yazımı ve indeksli/indekssiz okumayı ölçer.

[API ve veri güvenliği](docs/API.md)
