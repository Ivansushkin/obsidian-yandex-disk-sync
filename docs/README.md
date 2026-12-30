# Yandex Disk Sync · карта разработки

[Руководство пользователя](../README_RU.md) · [English](../README.md) · [Условия обновления](../CHANGELOG.md) · [Правила для агентов](../AGENTS.md)

## С чего начать

1. Выберите строку по симптому. Откройте нужное семейство в [каталоге](SYNC_USER_SCENARIOS.md). В нём зафиксирован ожидаемый результат, в [архитектуре](ARCHITECTURE.md) — границы ответственности.
2. Найдите конкретный ID. Команда выводит условие, ожидаемый результат, имена и файлы тестов, а также строки [ручных процедур](SMOKE_TESTS.md), которые охватывают этот сценарий.
3. Сверьте реализацию с ожиданием. При изменении поведения обновите строку каталога, профильный документ и подходящую проверку. Сохраняйте ID и ссылки. Разовые результаты и планы храните отдельно.

```bash
npm run --silent check:scenarios -- MOVE-009
npm run --silent check:scenarios -- FORCE-DIRECT
```

## От задачи к коду

<!-- prettier-ignore -->
| Симптом или задача | Сценарии | Где начинается обработка | Детали |
| --- | --- | --- | --- |
| Запуск, подключение нового устройства, миграция | [INIT](SYNC_USER_SCENARIOS.md#init), [MIG](SYNC_USER_SCENARIOS.md#mig) | [Запуск](../src/plugin-startup.ts), [загрузчик](../src/plugin-data-loader.ts), [старые форматы](../src/compatibility/stable-1x.ts) | [Архитектура](ARCHITECTURE.md) |
| Вход, выход, 401, смена папки | [AUTH](SYNC_USER_SCENARIOS.md#auth), [STATE](SYNC_USER_SCENARIOS.md#state) | [Авторизация](../src/auth/), [привязка](../src/sync/local/storage-binding.ts), [сохранение](../src/plugin-persistence.ts) | [Авторизация](AUTHORIZATION.md) |
| Пропущен обмен, приложение вернулось из фона | [LIFECYCLE](SYNC_USER_SCENARIOS.md#lifecycle), [MOBILE-RECOVERY](SYNC_USER_SCENARIOS.md#mobile-recovery) | [Возврат](../src/sync/mobile-recovery.ts), [таймер](../src/sync/scheduler.ts), [координатор](../src/sync/coordinator.ts) | [Очереди](PARALLELIZATION.md) |
| Запись запоздала, событие потеряно при полной сверке | [SYNC](SYNC_USER_SCENARIOS.md#sync), [CONCURRENT](SYNC_USER_SCENARIOS.md#concurrent) | [Полный проход](../src/sync/workflows/full.ts), [события](../src/sync/realtime/), [отправки](../src/sync/local/pending-uploads.ts) | [Правка во время обмена](URGENT_EDIT_DURING_FULL.md), [восстановление](LOCAL_REPLACEMENT_RECOVERY.md) |
| Неверный победитель, лишняя копия, автономные правки | [CONF](SYNC_USER_SCENARIOS.md#conf), [MULTI](SYNC_USER_SCENARIOS.md#multi) | [Выбор версии](../src/sync/reconciliation/conflicts.ts), [сохранение копий](../src/sync/reconciliation/conflict-settlement.ts) | [Конфликты](CONFLICTS.md) |
| Перенос или корзина | [MOVE](SYNC_USER_SCENARIOS.md#move), [RENAME-TRASH](SYNC_USER_SCENARIOS.md#rename-trash) | [Перенос](../src/sync/files/rename.ts), [пакет](../src/sync/realtime/rename-batch.ts) | [Параллельные операции](PARALLELIZATION.md) |
| Удаление файла или папки, восстановление | [DEL](SYNC_USER_SCENARIOS.md#del), [FDEL](SYNC_USER_SCENARIOS.md#fdel) | [Папки](../src/sync/files/folder-mutations.ts), [проверка права удаления](../src/sync/files/action-rules.ts), [запись](../src/sync/files/operations.ts) | [Конфликты](CONFLICTS.md) |
| Замена устройства или Диска | [FORCE-DIRECT](SYNC_USER_SCENARIOS.md#force-direct) | [Подтверждение](../src/sync/workflows/force-controller.ts), [замена](../src/sync/workflows/force-replacement.ts), [индекс](../src/sync/canonical/force-publication.ts) | [Force](FORCE_SYNC.md) |
| Архив, защитная копия, скрытые пути | [SAFE](SYNC_USER_SCENARIOS.md#safe), [PATH](SYNC_USER_SCENARIOS.md#path) | [Снимок](../src/backup/backup-snapshot.ts), [путь](../src/utils/path-utils.ts), [файлы Obsidian](../src/api/vault-adapter.ts) | [Резервные копии](BACKUP.md) |
| Пароль, смена режима или незавершённый переход | [ENC](SYNC_USER_SCENARIOS.md#enc), [TRANS](SYNC_USER_SCENARIOS.md#trans) | [Переход](../src/crypto/encryption-transition.ts), [восстановление](../src/crypto/recovery.ts), [приём](../src/sync/workflows/encryption-adoption.ts) | [Шифрование](E2E_ENCRYPTION.md) |
| Индекс, блокировка, сетевой сбой | [INDEX](SYNC_USER_SCENARIOS.md#index), [NET](SYNC_USER_SCENARIOS.md#net), [ERROR](SYNC_USER_SCENARIOS.md#error) | [Индекс](../src/sync/canonical/manager.ts), [транзакция](../src/sync/canonical/transaction.ts), [Диск](../src/api/yandex-client.ts) | [Чтение и запись](ARCHITECTURE.md) |
| Скорость, число запросов, память | [PERF](SYNC_USER_SCENARIOS.md#perf) | [Транспорт](../src/api/read-transport.ts), [окна передачи](../src/sync/files/transfer-windows.ts) | [Методика замеров](SYNC_PERFORMANCE_VALIDATION.md) |
| Настройки, сообщения, индикатор, журнал | [UI](SYNC_USER_SCENARIOS.md#ui), [DIAG](SYNC_USER_SCENARIOS.md#diag) | [Настройки](../src/settings-workflow.ts), [интерфейс](../src/ui/), [переводы](../src/i18n/) | [Статусы](ARCHITECTURE.md#диагностика-ui-и-проверки) |

При параллельной работе разделяйте файлы между исполнителями. Поручите одному человеку или агенту свести общие изменения каталога, типов и [точки сборки](../src/main.ts). Проверяйте общий результат после объединения.

## Разработка и проверки

Node.js 20.19+ и npm. `npm install` устанавливает зависимости и Husky. Для production нужен настроенный [параметр OAuth](AUTHORIZATION.md).

### Установка в несколько хранилищ

В локальном `.env` в корне проекта укажите абсолютные пути к папкам плагина.
Весь список заключите в одну пару кавычек, каждый путь запишите с новой строки.

```dotenv
YANDEX_PLUGIN_PATHS="
/path/to/test vault/.obsidian/plugins/yandex-disk-sync
/path/to/second vault/.obsidian/plugins/yandex-disk-sync
"
```

`npm run build` и каждая успешная пересборка `npm run dev` копируют
`main.js`, `manifest.json` и `styles.css` во все указанные папки.
Пустые строки и повторы пропускаются. Если список пуст, действует прежний
`YANDEX_PLUGIN_PATH`. Пути из переменных оболочки не используются.
После изменения `.env` перезапустите `npm run dev`.

Без путей, с флагом `--no-install` или при `CI=true` сборка остаётся в `build/`.
При ошибке копирования сборка укажет номер папки в списке и продолжит установку
в остальные. Перед повтором проверьте содержимое папки с ошибкой.

### Проверки без установки

```bash
npm run check:scenarios
npm run check:i18n
npm test
npm run lint
npm run format:check
npm run build -- --no-install
npm run check:bundle
npm run validate:release
git diff --check
```

- **Только документация.** Сверьте ссылки, форматирование и изменённые утверждения. Для сценариев выполните `check:scenarios` без сборки и подключения к Диску. Для кода действуют [правила репозитория](../AGENTS.md).
- **Проверка поведения.** `npm test` выполняет основной набор. [Стенд производительности](SYNC_PERFORMANCE_VALIDATION.md) проверяет также содержимое и очереди. Отдельная команда `npm run test:force-fencing` исследует поздние запросы других устройств. Force не гарантирует отмену уже отправленных запросов.
- **Локальная конфигурация.** Агент не читает `.env`, данные авторизации, журналы и содержимое сборки. Запускайте доверенные команды, работающие с закрытыми данными, с подавлением потенциально чувствительного вывода до его захвата. Проверяйте код завершения и безопасные метаданные.

## Выпуск

`validate:release` проверяет метаданные версии, состав сборки и ссылки каталога. Перед выпуском пройдите [ручную приёмку](SMOKE_TESTS.md) на двух независимых профилях с реальным Диском, без шифрования и с ним. Запишите ревизию, дату, версии Obsidian, платформы, режим шифрования, ожидаемые и фактические результаты, а также пропуски проверки.
