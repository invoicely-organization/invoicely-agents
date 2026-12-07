# Invoicely agents: какво още се ползва

От 07.12.2026 runner-ът е спрян (решение на Йоан). Задачите се правят в сесия на Claude Code в `~/projects/invoicely`
по неговия `CLAUDE.md`: там са източниците, кой източник печели и редът на работа.

## Какво от това repo се ползва

- Ревюто в CI на всеки PR в `invoicely`: `.github/workflows/review.yml`, `scripts/review-pr.mjs`, `agents/reviewer.md`
  и skill-ът `skills/bg-vat/`. Промяна тук сменя ревюто на всички PR-и.
- `skills/bg-vat/`: правилата за ДДС; сесиите в `invoicely` го четат оттук.
- `node factory/factory.mjs knowledge`: обновява копието на документите от Linear в `~/projects/invoicely-knowledge`.

## Какво е спряно

- Runner-ът (`factory/`): launchd услугата `com.invoicely.runner` е изключена, plist-ът е в
  `~/.invoicely/com.invoicely.runner.plist.disabled`.
- Агентите test-author и implementer и hook-овете в `hooks/`: бяха за runner-а и не се зареждат в сесиите.
  design-reviewer, който сесиите ползват, е в `invoicely/.claude/agents/`; `agents/design-reviewer.md` тук е
  копието на runner-а и остава само заради тестовете му.

## Правила

- С Йоан: български, кратко и точно, без em dash и стрелки, само прави кавички (").
- Тайните в `~/.invoicely` (`.env`, `github-app.pem`, `cache/`, `gh-bot/`, `originals/`): не ги чети и не ги показвай.
- Никакъв push в main, force push или пропускане на git hooks (`--no-verify`). Промяна влиза само през PR; сливане при зелен CI и
  ревю PASS на последния commit.
- Промени в `.github/workflows` се пушват от акаунта на Йоан.
