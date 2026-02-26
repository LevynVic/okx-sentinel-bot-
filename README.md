# OKX Sentinel Bot 🤖

Telegram-бот для збору статистики опціонів BTC/ETH з OKX. Працює 24/7 на Railway.

## Що збирає (кожні 5 хв)
- BTC/ETH spot ціна
- ATM премія (call + put)
- OTM call/put ціни та сума
- IV (Implied Volatility) через Black-Scholes
- RV (Realized Volatility) з 1-хвилинних свічок
- BVOL24H з BitMEX
- IV Rank (відносно останніх 30 днів)

## X2 логіка
**Ціна конструкції** = мінімальна OTM премія за день × 1.10  
**Ціль x2** = ціна конструкції × 2  
Якщо будь-яка OTM нога (call АБО put) досягає цілі x2 — бот одразу надсилає повідомлення і зберігає подію.

## Команди
| Команда | Опис |
|---------|------|
| `/status` | Поточні дані в реальному часі |
| `/stats_day` | Статистика за сьогодні (тільки вікно 10:30–16:30) |
| `/stats_week` | Статистика за тиждень по днях |
| `/best` | Топ-5 найдешевших входів + повна x2 статистика |
| `/export` | Вивантажити весь CSV |

Щодня о **16:35 Київ** — автоматичний підсумок дня.

---

## Деплой на Railway

### 1. Створити Telegram бота
1. Відкрий [@BotFather](https://t.me/BotFather) в Telegram
2. `/newbot` → придумай назву → отримай `BOT_TOKEN`
3. Напиши боту будь-що, потім відкрий:  
   `https://api.telegram.org/bot<TOKEN>/getUpdates`  
   → знайди `"chat":{"id":XXXXXXX}` — це твій `CHAT_ID`

### 2. Задеплоїти на Railway
1. Зареєструйся на [railway.app](https://railway.app)
2. New Project → Deploy from GitHub repo (або завантаж папку)
3. У Settings → Variables додай:
   ```
   TELEGRAM_BOT_TOKEN=xxxxxxx:xxxxxxxxxxxxxxxxx
   TELEGRAM_CHAT_ID=123456789
   DATA_DIR=/data
   ```
4. У Settings → Add Volume → mount path: `/data`  
   _(щоб SQLite база не зникала при рестарті)_
5. Railway автоматично знайде `package.json` і запустить `npm start`

### 3. Перевірити
Напиши `/status` боту — він відповість поточними даними.

---

## Локальний запуск
```bash
npm install
cp .env.example .env
# заповни .env
npm run dev
```

## .env.example
```
TELEGRAM_BOT_TOKEN=your_token_here
TELEGRAM_CHAT_ID=your_chat_id_here
DATA_DIR=./data
```
