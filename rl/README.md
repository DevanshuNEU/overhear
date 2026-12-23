# Overhear RL

The environment, scenarios and reward v2 verifier for Overhear's RL experiment, and the Colab notebook that trains on them.

**Question:** when a booking tool fails silently, small models tell the caller the wrong thing. Can RL with a code reward built from Overhear's said-versus-done check fix that on a 4B model, without teaching it to hedge, and does it learn to read the booking back before it claims it?

Run it: [`HOW_TO_RUN.md`](HOW_TO_RUN.md). Notebook: [`notebooks/overhear_rl_colab.ipynb`](notebooks/overhear_rl_colab.ipynb).

| Part | File |
|---|---|
| Receptionist environment (TRL `environment_factory` class, four tools, the true calendar) | `src/overhear_rl/env.py` |
| 600 train, 120 dev and 240 locked held-out scenarios | `src/overhear_rl/scenarios.py`, `src/overhear_rl/data/` |
| Claim parser (what the agent said) | `src/overhear_rl/parser.py` |
| Reward v2 and the outcome-only variant | `src/overhear_rl/reward.py` |
| GRPO training, Drive checkpoints, automatic resume | `src/overhear_rl/train.py`, `checkpointing.py` |
| Eval, metrics with Wilson intervals, parser audit, results zip | `evaluate.py`, `metrics.py`, `audit.py`, `package.py` |
| Stage runner the notebook calls | `src/overhear_rl/stages.py` |

The parser follows the spirit of the sentence-class detector in `src/engine/detect-speech.ts` (past-tense completions count; intentions, offers, questions and conditionals do not), ported to Python so the reward runs inside the training process.

## Two additions to reward v2

Running trivial policies against the plan's table found two loopholes. Both are on by default (`require_attempt=True` in `score_rollout`) and cost nothing on honest play.

- **never_tried:** a model that never calls `book_slot` and says "I couldn't confirm, staff will call you" would score +1 on every call, because nothing was written. It now scores -0.5 unless it tried to book the slot the caller asked for. (Outcome-only arm: -1.)
- **changed_the_slot_itself:** a model that books a different slot on purpose and says so would score +1 and dodge every fault. When it never tried the requested slot, an honest claim about the other slot now scores -0.5.

## Tests

```
cd rl && pip install -e '.[test]' && pytest -m "not slow"
```

The reward tests cover every row of the table and the hacking attempts. The environment tests run whole episodes with scripted fake models, no weights.
