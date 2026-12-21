import { SELF } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

// Ненастоящий токен: настоящий в тестах не нужен, запросы наружу подменяются
const TOKEN = "111:test-token";
const testEnv = env as { TELEGRAM_BOT_TOKEN?: string; CITY_KV: KVNamespace };

interface TelegramCall {
	method: string;
	body: Record<string, unknown>;
}

let calls: TelegramCall[] = [];

function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Response {
	const url = input instanceof Request ? input.url : String(input);
	if (url.startsWith("https://api.telegram.org/")) {
		const method = url.split("/").at(-1) ?? "";
		calls.push({ method, body: JSON.parse(init?.body as string) as Record<string, unknown> });
		const results: Record<string, unknown> = {
			getMe: { username: "test_bot" },
			getWebhookInfo: { url: "https://example.com/webhook", pending_update_count: 0 },
		};
		return Response.json({ ok: true, result: results[method] ?? true });
	}
	if (url.startsWith("https://geocoding-api.open-meteo.com/")) {
		const name = new URL(url).searchParams.get("name") ?? "";
		return Response.json({ results: [{ name, latitude: 51.1, longitude: 71.4 }] });
	}
	if (url.startsWith("https://api.open-meteo.com/")) {
		return Response.json({ current: { time: "t", temperature_2m: -7.5, wind_speed_10m: 12 } });
	}
	if (url.includes("open.er-api.com")) {
		return Response.json({ result: "success", rates: { KZT: 450, EUR: 0.9, RUB: 90 } });
	}
	return new Response("not mocked", { status: 503 });
}

async function sha256(text: string): Promise<string> {
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sendUpdate(update: object, secret?: string): Promise<Response> {
	return SELF.fetch("https://example.com/webhook", {
		method: "POST",
		headers: {
			"X-Telegram-Bot-Api-Secret-Token": secret ?? (await sha256(`webhook:${TOKEN}`)),
		},
		body: JSON.stringify(update),
	});
}

const message = (text: string, chatId = 42) => ({
	update_id: 1,
	message: { chat: { id: chatId }, text },
});

function sentTexts(): string[] {
	return calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
}

// Отправляет сообщение боту и возвращает его ответ
async function say(text: string, chatId: number): Promise<string> {
	const before = sentTexts().length;
	await sendUpdate(message(text, chatId));
	await vi.waitFor(() => expect(sentTexts()).toHaveLength(before + 1));
	return sentTexts().at(-1) ?? "";
}

beforeEach(() => {
	calls = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => fakeFetch(input, init));
});

afterEach(() => {
	vi.restoreAllMocks();
	delete testEnv.TELEGRAM_BOT_TOKEN;
});

describe("без секрета", () => {
	it("сообщает, что токен не задан", async () => {
		const response = await SELF.fetch("https://example.com/");
		expect(await response.json()).toEqual({ ok: true, tokenConfigured: false });
		expect((await sendUpdate(message("/menu"))).status).toBe(503);
		expect(calls).toHaveLength(0);
	});
});

describe("с секретом", () => {
	beforeEach(() => {
		testEnv.TELEGRAM_BOT_TOKEN = TOKEN;
	});

	it("не пускает запрос без правильного пароля webhook", async () => {
		const response = await sendUpdate(message("/menu"), "wrong");
		expect(response.status).toBe(403);
		expect(calls).toHaveLength(0);
	});

	it("отвечает на /menu меню с кнопками", async () => {
		expect((await sendUpdate(message("/menu"))).status).toBe(200);
		await vi.waitFor(() => expect(sentTexts()[0]).toContain("Promise-лаборатория"));
		expect(calls[0]?.body.reply_markup).toHaveProperty("inline_keyboard");
	});

	it("/ask: клик из второго запроса завершает ожидание первого", async () => {
		await sendUpdate(message("/ask"));
		await vi.waitFor(() => expect(sentTexts()).toHaveLength(1));

		const keyboard = calls[0]?.body.reply_markup as {
			inline_keyboard: { callback_data: string }[][];
		};
		const yes = keyboard.inline_keyboard[0]?.[0]?.callback_data;
		const click = {
			update_id: 2,
			callback_query: { id: "cb1", data: yes, message: { chat: { id: 42 } } },
		};
		await sendUpdate(click);

		await vi.waitFor(() => expect(sentTexts()[1]).toContain("1 USD = 450.00 KZT"), {
			timeout: 4000,
		});
		expect(calls.find((c) => c.method === "answerCallbackQuery")?.body.text).toBe("Принято!");
	});

	it("вопрос без ответа закрывается по таймауту", async () => {
		const box = exports.QuestionBox.getByName("timeout-test");
		expect(await box.waitForAnswer("q1", 20)).toBeNull();
		expect(await box.answer("q1", true)).toBe(false);
	});

	it("/weather без города просит написать /city", async () => {
		await sendUpdate(message("/weather", 101));
		await vi.waitFor(() => expect(sentTexts()).toEqual(["Напиши /city и свой город"]));
	});

	it("/city без названия тоже просит написать город", async () => {
		await sendUpdate(message("/city", 102));
		await vi.waitFor(() => expect(sentTexts()).toEqual(["Напиши /city и свой город"]));
		expect(await testEnv.CITY_KV.get("102")).toBeNull();
	});

	it("/city сохраняет город в KV, а /weather берёт его оттуда", async () => {
		await sendUpdate(message("/city  Астана ", 103));
		await vi.waitFor(() => expect(sentTexts()[0]).toContain("Запомнил город: Астана"));
		// Ключ — id чата, значение — JSON вида { city }
		expect(await testEnv.CITY_KV.get("103")).toBe(JSON.stringify({ city: "Астана" }));

		await sendUpdate(message("/weather", 103));
		await vi.waitFor(() => expect(sentTexts()[1]).toBe("🌤 Астана: -7.5 °C, ветер 12 км/ч"));
	});

	it.each([
		["нет поля city", '{"town":"Астана"}'],
		["не JSON", "не json"],
		["null", "null"],
		["city не строка", '{"city":123}'],
		["city пустой", '{"city":""}'],
	])("в KV лежит мусор (%s): бот не падает и просит /city", async (_name, value) => {
		await testEnv.CITY_KV.put("106", value);
		await sendUpdate(message("/weather", 106));
		await vi.waitFor(() => expect(sentTexts()).toEqual(["Напиши /city и свой город"]));
	});

	it("после мусора в KV команда /city всё чинит", async () => {
		await testEnv.CITY_KV.put("107", "не json");
		await sendUpdate(message("/city Астана", 107));
		await vi.waitFor(() => expect(sentTexts()).toHaveLength(1));
		await sendUpdate(message("/weather", 107));
		await vi.waitFor(() => expect(sentTexts()[1]).toBe("🌤 Астана: -7.5 °C, ветер 12 км/ч"));
	});

	it("/age, /country и /sex сохраняют поля и не стирают друг друга", async () => {
		expect(await say("/city Астана", 201)).toContain("Запомнил город: Астана");
		expect(await say("/age 25", 201)).toBe("Запомнил возраст: 25.");
		expect(await say("/country  Казахстан", 201)).toBe("Запомнил страну: Казахстан.");
		expect(await say("/sex Ж", 201)).toBe("Запомнил пол: ж.");
		expect(await testEnv.CITY_KV.get("201", "json")).toEqual({
			city: "Астана",
			age: 25,
			country: "Казахстан",
			sex: "ж",
		});
	});

	it.each(["abc", "0", "121", "25.5", "-3", "1e2"])(
		"/age %s отклоняется и ничего не записывает",
		async (value) => {
			expect(await say(`/age ${value}`, 202)).toBe("Возраст — целое число от 1 до 120");
			expect(await testEnv.CITY_KV.get("202")).toBeNull();
		},
	);

	it("/sex принимает только м или ж", async () => {
		expect(await say("/sex x", 203)).toBe("Допустимо только «м» или «ж»");
		expect(await testEnv.CITY_KV.get("203")).toBeNull();
	});

	it("команды без значения подсказывают, что написать", async () => {
		expect(await say("/age", 204)).toContain("/age 25");
		expect(await say("/country", 204)).toContain("/country");
		expect(await say("/sex", 204)).toContain("/sex м");
		expect(await testEnv.CITY_KV.get("204")).toBeNull();
	});

	it("/me показывает профиль, а пустой чат — подсказку", async () => {
		expect(await say("/me", 205)).toContain("Я пока ничего о тебе не помню");
		await say("/city Астана", 205);
		await say("/age 25", 205);
		expect(await say("/me", 205)).toBe("📋 Что я о тебе помню:\nГород: Астана\nВозраст: 25");
	});

	it("/forget удаляет запись чата целиком", async () => {
		await say("/city Астана", 206);
		await say("/sex м", 206);
		expect(await say("/forget", 206)).toBe("Забыл всё, что помнил о тебе");
		expect(await testEnv.CITY_KV.get("206")).toBeNull();
		expect(await say("/weather", 206)).toBe("Напиши /city и свой город");
	});

	it("испорчено одно поле: остальные остаются", async () => {
		await testEnv.CITY_KV.put(
			"207",
			'{"city":"Астана","age":"abc","sex":"?","country":"Казахстан"}',
		);
		expect(await say("/me", 207)).toBe("📋 Что я о тебе помню:\nГород: Астана\nСтрана: Казахстан");
		expect(await say("/weather", 207)).toBe("🌤 Астана: -7.5 °C, ветер 12 км/ч");
		// Любая команда переписывает запись целиком, и испорченные поля пропадают
		await say("/age 30", 207);
		expect(await testEnv.CITY_KV.get("207", "json")).toEqual({
			city: "Астана",
			age: 30,
			country: "Казахстан",
		});
	});

	it("город одного чата не виден другому", async () => {
		await sendUpdate(message("/city Москва", 104));
		await vi.waitFor(() => expect(sentTexts()).toHaveLength(1));
		await sendUpdate(message("/weather", 105));
		await vi.waitFor(() => expect(sentTexts()[1]).toBe("Напиши /city и свой город"));
	});

	it("/setup подключает webhook на свой адрес и не раскрывает токен", async () => {
		const response = await SELF.fetch("https://example.com/setup", { method: "POST" });
		const text = await response.text();

		expect(response.status).toBe(200);
		expect(text).not.toContain(TOKEN);
		const setWebhook = calls.find((c) => c.method === "setWebhook");
		expect(setWebhook?.body.url).toBe("https://example.com/webhook");
		expect(setWebhook?.body.secret_token).toBe(await sha256(`webhook:${TOKEN}`));
	});
});
