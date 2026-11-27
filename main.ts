// SteadyScalp — a small, repeatable bonding-curve scalper for agent-fun/replay/v2.
// The grader runs `node /bot/main.ts`; all decisions live in strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
