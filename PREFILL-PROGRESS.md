# Полоска prefill (`pi-prefill`) не работает на `strata-auto`

Документ переносит сюда разработку: починка делается в этом репозитории, а не в `pi-prefill`.

## Симптом

`pi-prefill` (https://pi.dev/packages/pi-prefill) рисует полосу чтения промпта, только если сервер прислал
`prompt_progress` в SSE-чанке. На `strata/strata-auto` полоски нет никогда. На `strata/iq3_xxs` — есть.

## Замеры на живой машине (не догадка)

Окружение: pi 1.8.0, провайдер `strata` (`~/.pi/agent/strata-provider.json`: `baseUrl=http://127.0.0.1:8080/v1`),
Strata control 0.1.77 + engine 0.1.73, модель `Qwen3.8-Flash-Next-IQ3_XXS`.

**1. Сервер умеет отдавать прогресс** — `curl` прямо в `/v1/chat/completions` с `return_progress: true`:

| длина промпта | кадров `prompt_progress` |
|---|---|
| 137 токенов | 0 |
| 8 060 токенов | 0 |
| 24 060 токенов | 2: `{"total":24060,"cache":0,"processed":8192,"time_ms":12675}`, `processed:16384,"time_ms":19851` |

Движок печатает `--prefill auto: 8192 tokens` (`strata serve: prompt chunk auto: 8192 tokens`), а по докам Strata
одно обновление на чанк и «промпт короче одного чанка не присылает ничего». Отсюда нули в первых двух строках —
это не баг, это физика движка.

**2. `pi-prefill` получает правильный конфиг** (`PI_PREFILL_DEBUG=1`, `PI_PREFILL_DEBUG_LOG=F:/t-auto.log`):

```
start views=label,bar,percent,tokens,tps,eta providers=llama.cpp,strata significantTokens=1024
generation started
```

`~/.pi/agent/settings.json` уже содержит `"prefill": { "providers": ["llama.cpp","strata"], ... }` — расширении
известно про нашего провайдера.

**3. Но флаг не добавляется, пока не сменить модель на физическую** (`--model strata/iq3_xxs`):

```
start ... providers=llama.cpp,strata significantTokens=1024
inject return_progress provider=strata
progress total=19659 cache=0 processed=8192  time_ms=12605 tracking=true
progress total=19659 cache=0 processed=16384 time_ms=19738 tracking=true
generation started
```

## Root cause

`pi-prefill` фильтрует по API модели (`node_modules/pi-prefill/extensions/prefill.ts`):

```ts
const api = ctx.model?.api;
if (api !== OPENAI_COMPLETIONS_API) return false;   // return_progress не добавляется
```

`strata-auto` — виртуальная модель из `index.ts` (`pi.registerVirtualModel`). Pi строит её каталожную запись в
`pi-coding-agent/dist/core/virtual-models.js`:

```js
export const VIRTUAL_MODEL_API = "pi-virtual";
// createVirtualModel(): api: VIRTUAL_MODEL_API, provider: definition.provider
```

то есть на `before_provider_request` у нас `provider === "strata"` (совпало), а `api === "pi-virtual"`
(не совпало) → гейт закрыт → `return_progress: true` в payload не попадает → Strata не шлёт `prompt_progress`.

Важно: маршрутизация happens before the provider call — «everything below the routing step only sees physical
models» (комментарий в `virtual-models.ts`), так что до Strata уходит нормальный `openai-completions`-запрос на
`iq3_xxs`. Чинить надо не роутинг, а точку, где payload уходит на улицу.

## Решение в этом репозитории (подтверждено, viable)

Точка инъекции уже есть: `src/provider.ts` принимает `dependencies.streams` и отдаёт pi свои
`stream`/`streamSimple`:

```ts
stream: (model, context, options) => streams.stream(model, context, options),
streamSimple: (model, context, options) => streams.streamSimple(model, context, options),
```

Встроенный `openai-completions` (`pi-ai/dist/api/openai-completions.js:127`) перед отправкой вызывает
`options?.onPayload?.(params, model)` и использует возвращённый payload (`StreamOptions.onPayload` в
`pi-ai/dist/types.d.ts:69`). Значит провайдер может добавить флаг сам, независимо от того, виртуальная была
выборка или физическая, и не трогая цепочку хуков pi.

Черновик (`src/provider.ts`):

```ts
import type { ProviderStreams, RefreshModelsContext } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";

// Strata отдаёт prompt_progress только когда запрос явно просит прогресс (serve/server.py:
// `want_progress = bool(req.get("return_progress"))`). Без этого pi-prefill нечему рисовать полосу.
function withPrefillProgress(streams: ProviderStreams, enabled: boolean): ProviderStreams {
  if (!enabled) return streams;
  const ask = <T extends { onPayload?: (payload: unknown, model: unknown) => unknown }>(
    options: T | undefined,
  ) => {
    const inner = options?.onPayload;
    return {
      ...options,
      onPayload: async (payload: unknown, model: unknown) => {
        const withFlag = payload && typeof payload === "object" ? { ...(payload as object), return_progress: true } : payload;
        return (await inner?.(withFlag, model)) ?? withFlag;
      },
    };
  };
  return {
    ...streams,
    stream: (model, context, options) => streams.stream(model, context, ask(options)),
    streamSimple: (model, context, options) => streams.streamSimple(model, context, ask(options)),
  };
}
```

и в `createStrataProvider`:

```ts
const streams = withPrefillProgress(dependencies.streams ?? openAICompletionsApi(), config.prefillProgress ?? true);
```

Ключ конфига `prefillProgress` (default `true`) добавить в `src/config.ts` и `strata-provider.example.json`.

Почему это работает для `strata-auto`: маршрутизация отрабатывает до вызова провайдера, и `withVirtualModels()`
в pi для получившейся **физической** модели вызывает именно наш `provider.stream` → наш обёрнутый `onPayload`
живёт на этом пути. Проверить тестом ниже.

## Побочный эффект, о котором надо знать

Прогресс приходит одним обновлением на чанк промпта. У Strata чанк `auto` = 8192 токенов, поэтому на коротких
ходах полоски не будет ни при каких настройках. Варианты: `--prefill 2048` в
`%LOCALAPPDATA%/Strata/install/strata-iq3_xxs.json` (движок предупреждает, что на NVIDIA с 12 GiB `auto` держит
8192, чтобы заимы промпта не вытесняли горячие слоты экспертов — уменьшение чанка может стоить скорости), либо
принять полосу только на больших промптах.

## Проверка

1. Юнит-тест рядом с `test/provider.test.ts`: фейковый `streams` логирует payload, утверждение —
   `payload.return_progress === true` и для `stream`, и для `streamSimple`; отдельный кейс «виртуальная выборка не
   мешает» (payload собирается уже для физической модели).
2. Сквозной прогон (промпт > 8192 токенов):

```bash
PI_PREFILL_DEBUG=1 PI_PREFILL_DEBUG_LOG=F:/t-auto.log \
  pi -p --no-session --no-tools --model strata/strata-auto @F:/filler.txt
grep -aE 'inject|progress total' /f/t-auto.log
```

Ожидание: строки `progress total=... processed=8192 ...` появляются и на `strata-auto`. До патча — только на
`strata/iq3_xxs`.

3. Не регрессировать: `npm run check` (`typecheck` + `test`) и `npm run test:e2e`.

## Альтернативы, которые хуже

- Патчить `shouldRequestProgress` в `pi-prefill` (пропускать `api === "pi-virtual"`): правка в чужом npm-пакете,
  слетает при `pi update`, и решает проблему только для этого одного расширения.
- Править `serve/server.py` Strata на «всегда слать прогресс»: чужой установленный компонент, перезаписывается
  обновлением Strata, и добавляет кадры всем остальным клиентам.

## Починено (реализовано здесь, коммит `3a330bf`)

`createStrataProvider` оборачивает `stream`/`streamSimple` и добавляет `return_progress: true` в payload через
`onPayload` — до колбэка вызывающей стороны, чтобы её собственный `onPayload` видел флаг и мог вернуть свой payload.
Опция `prefillProgress` (по умолчанию `true`, `PI_STRATA_PREFILL_PROGRESS=0` выключает).

Юнит-тесты: `test/prefill.test.ts` — флаг на обеих ветках, отсутствие флага при `prefillProgress: false`,
и что колбэк расширения получает уже размеченный payload и его возврат побеждает. 65/65 PASS, `typecheck` чисто.

Живая проверка (`PI_PREFILL_DEBUG=1`, промпт ~19K токенов = 74900 символов, pi-prefill `views=...` активен):

```text
strata/strata-auto  ->  progress total=15647 cache=0 processed=8192 time_ms=12714 tracking=true
strata/iq3_xxs      ->  progress total=15655 cache=0 processed=8192 time_ms=12741 tracking=true
```

До правки на `strata-auto` в том желоге была только строка `generation started`, без `progress total`.
Регрессий нет: `npm run test:e2e` — 14/14 PASS. Попутно поправлен e2e-харнес: песочницы записывали
`strata-provider.json` без `provider`, поэтому каталог регистрировался под `local` и шаги, ищущие модель под
`strata`, падали (`assert.ok(automatic)`).
