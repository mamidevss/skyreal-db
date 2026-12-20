# API

## Model ve şema

db.collection(name) şemasız kullanım sağlar. db.model(name, definition) şemayı bağlantı nesnesine kaydeder. Aynı tanımı model çağrılarında yeniden kullanabilirsiniz. Aynı bağlantıdaki koleksiyon tutamaçları bu şemayı kullanır. Şemaları uygulama açılışında, tutamaçları edinmeden ve sunucuyu başlatmadan önce kaydedin.

String, Number, Boolean, Array, Object, Date, Schema ve Mixed alanları desteklenir. [String] gibi tek elemanlı diziler, dizi elemanlarına şema uygular. Varsayılan değerler eklemede uygulanır. validate fonksiyonu senkron çalışır ve geçerli değerler için true döndürür. Tanımda belirtilmeyen alanlar korunur. Değerler sonlu sayılar, diziler, düz nesneler ve Date dahil desteklenen belge türlerinden oluşur. Yollar noktayla ayrılır. Belge kimliği verilirse boş olmayan bir dize olmalıdır; verilmezse UUID oluşturulur.

## Sorgular

- find, findOne ve findById await edilebilir. Bir sorguya sort, limit, skip ve select uygulanabilir. exec sorguyu yürütür. Her yürütme o anda erişilebilen veri durumunu okur.
- Eşitlik tüm alan değerini karşılaştırır. $in ve $nin, dizi alanlarında elemanları da karşılaştırır. $regex dizelerde ve dize dizilerinde RE2 sözdizimini kullanır. Desteklenen bayraklar i, m, s ve u. Aralık karşılaştırmaları aynı türdeki skaler değerleri veya Date değerlerini karşılaştırır.
- Sıralama yönü 1 veya -1'dir. Projeksiyon alan seçiminde 1, alan çıkarmada 0 kullanır. _id seçimden ayrıca çıkarılabilir.
- distinct dizi alanlarından benzersiz elemanlar döndürür. paginate toplam kayıt, toplam sayfa ve sayfadaki kayıtları tek okuma üzerinden hesaplar.
- aggregate, $match, $sort, $skip, $limit, $project, $group ve $count aşamalarını destekler. Gruplama operatörleri $sum, $avg, $min, $max, $first, $last, $push ve $addToSet.
- updateOne ve updateMany matchedCount ve modifiedCount verir. findOneAndUpdate varsayılan olarak güncellenmiş belgeyi döndürür; returnDocument ayarı before değeri alabilir. Silme metotları deletedCount veya findOneAndDelete için silinen belgeyi döndürür.
- bulkWrite sıralı ve atomiktir. Operasyon şekli örneği: { updateOne: { filter: { _id: "a" }, update: { $inc: { score: 1 } } } }. Ekleme biçimleri insertOne ve insertMany olup sırasıyla document ve documents alır. Benzersizlik toplu işlemin son durumunda kontrol edilir.
- createIndex("email", { unique: true }) bir alan eşitlik indeksi kurar. Eksik alanlar indekse girmez. Koleksiyon başına _id indeksi otomatik vardır. İndeks tanımları kalıcıdır; açılışta bellek içi indeksler yeniden hesaplanır.

## Depolama ve kurtarma

Her veri dizini tek Node.js süreci ve tek bağlantı tarafından açılır. Diğer süreçler verilere sunucu üzerinden erişebilir. Kilitler yerel dosya sisteminde atomik hard-link işlemleri ve süreç kimliğiyle koordine edilir. Eski süreç kimliği işletim sistemi tarafından canlı başka bir sürece atanmışsa motor güvenli tarafta kalıp bağlantıyı reddeder. Kilit nesilleri veri dizininde saklanır. Paylaşımlı ağ dosya sistemleri ve birden fazla makinenin aynı dizine yazması destek kapsamı dışındadır.

Okumalar güncel bellek durumundan yapılır. Yazılar sıraya alınır. Her başarılı yazım, checksum içeren tam durumlu WAL kaydını geçici dosyaya yazıp senkronize eder ve atomik olarak yayımlar. sync() ile veya disconnect() sırasında checkpoint alınır. Açılışta checksum doğrulaması ve WAL kurtarması yapılır. POSIX sistemlerinde dizin değişiklikleri de senkronize edilir. Windows üzerinde Node.js dizin fsync sağlamadığı için süreç çökmesine karşı kurtarma desteklenir, elektrik kesintisi anındaki dizin metadata kalıcılığı dosya sistemine bağlıdır.

db.transaction(async tx => { ... }) çağrısında tx.collection veya tx.model kullanın. İşlem adımlarını await edin. Callback hata verirse işlem geri alınır. Callback içinden ağ isteği veya uzun süreli bekleme yapıldığında sıradaki veritabanı işlemleri bekler.

db.backup(file) mevcut dosyanın üzerine yazmadan tutarlı bir yedek üretir. Hedef, veritabanı dizininin dışında bulunmalı ve üst dizini mevcut olmalıdır. db.restore(file) doğrulanmış yedekle bütün koleksiyonları atomik olarak değiştirir. Yedekler ve veritabanı dosyaları okunabilir belge verisi içerir. Depolama konumuna işletim sistemi izinleriyle erişim kontrolü uygulayın.

Motor veri kümesini bellekte tutar. Dayanıklılık için her yazımda tam durum diske yazılır. Toplu yazım çok sayıda değişikliği tek WAL kaydında birleştirir. Kapasite planlamasında bellek ve her yazımda kodlanan veri boyutunu dikkate alın.

## HTTP

GET /health, bağlantı durumuna göre 200 veya 503 verir. POST /v1/collections/<collection>/<method> koleksiyon işlemlerini çağırır. Authorization başlığı Bearer <token> biçimindedir. JSON gövdesi örneği:

~~~json
{"args":[{"age":{"$gte":18}},{"limit":10}]}
~~~

İstek ve yanıt gövdeleri JSON'dur. Başarılı sonuç data alanında gelir. TypeScript/JavaScript istemcisi Date ve RegExp taşıyabilmek için sürümlenmiş skyreal/1 kodlamasını otomatik kullanır. Salt JSON istekleri $regex içinde dize desenleri taşıyabilir. Token izinleri read, write veya admin olarak verilir; index yönetimi admin ister. Token koleksiyon kapsamı belirtilmezse tüm koleksiyonlara uygulanır. Hız sınırı doğrudan bağlantının IP adresine göre işler.
