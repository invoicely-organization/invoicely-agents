# Role rules: frontend

This task is a frontend task. These rules come from ADR-001 (Frontend architecture) and INV-100 (the theme with tokens). They add to your agent instructions; where they are stricter, they win.

## Bounds

- Change only `apps/web/**`, `e2e/**` and `README.md`.
- Never change `apps/api/**`, `packages/db/**`, `packages/domain/**` or `packages/shared/**`. The contract in `packages/shared` changes only in a contract task, which has neither the frontend nor the backend label. When the screen needs something the contract lacks, stop and say so.

## Rules

1. Components: use only the components in `shared/ui` (shadcn/ui) and `shared/components` (DataTable, MoneyCell, MoneyInput, DateInput, PageState, AiField, FileViewer). A new component that more than one slice can use goes to `shared/components`, never into a feature.
2. Styling: only Tailwind classes built on the theme tokens (`bg-primary`, `text-muted-foreground`, `p-4`). No arbitrary values such as `w-[13px]`, no inline `style`, no literal colours (`#1d4ed8`, `rgb(...)`, `text-blue-600`).
3. Data: only through the generated Orval client and its query keys in `shared/api`; no `fetch`, axios or Supabase client for data. Types, zod schemas, enums and error codes come from `packages/shared` and are never written again by hand.
4. Screens: build and test every screen against the MSW examples generated from the contract. The loading, empty and error states go through `PageState` (with the data state, four in all), and the screen test walks through each of them.
5. Texts and values: no text in JSX or in `aria-label`, `title`, `placeholder` and `alt`; texts live in the slice's `texts.ts`. Amounts are shown only with `MoneyCell` and entered only with `MoneyInput`; dates are entered only with `DateInput`. The browser never adds, rounds or converts money.
6. Accessibility: everything works with the keyboard (Tab, Enter, Esc), the focus is always visible, a dialog keeps the focus inside and gives it back. axe in Playwright finds no violation rated "serious" or "critical".
7. Company: `companyId` comes only from the URL (`/c/$companyId/...`, read with `useCompanyId()`). No global store (Redux, Zustand, a context with the "current company"); state lives in the query cache, the URL and the component.
