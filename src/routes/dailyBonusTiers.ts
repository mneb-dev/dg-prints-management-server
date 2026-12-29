import { Router } from 'express';

import {
  countDailyBonusTiers,
  createDailyBonusTier,
  deleteDailyBonusTier,
  DuplicateDailyBonusTierError,
  listDailyBonusTiers,
  updateDailyBonusTier,
} from '../data/dailyBonusTierStore.js';
import { requireAuth, requireSuperadminOrPermission } from '../middleware/auth.js';

const router = Router();

router.use(requireAuth);

function validatePositiveNumber(value: unknown, field: string): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return `"${field}" must be a positive number`;
  }
  return null;
}

router.get('/', async (_req, res, next) => {
  try {
    res.json(await listDailyBonusTiers());
  } catch (err) {
    next(err);
  }
});

router.post('/', requireSuperadminOrPermission('manage_settings'), async (req, res, next) => {
  try {
    const thresholdError = validatePositiveNumber(req.body?.threshold, 'threshold');
    if (thresholdError) {
      res.status(400).json({ error: thresholdError });
      return;
    }
    const amountError = validatePositiveNumber(req.body?.amount, 'amount');
    if (amountError) {
      res.status(400).json({ error: amountError });
      return;
    }
    const tier = await createDailyBonusTier({ threshold: req.body.threshold, amount: req.body.amount });
    res.status(201).json(tier);
  } catch (err) {
    if (err instanceof DuplicateDailyBonusTierError) {
      res.status(409).json({ error: err.message });
      return;
    }
    next(err);
  }
});

router.put('/:id', requireSuperadminOrPermission('manage_settings'), async (req, res, next) => {
  try {
    if (req.body?.threshold !== undefined) {
      const thresholdError = validatePositiveNumber(req.body.threshold, 'threshold');
      if (thresholdError) {
        res.status(400).json({ error: thresholdError });
        return;
      }
    }
    if (req.body?.amount !== undefined) {
      const amountError = validatePositiveNumber(req.body.amount, 'amount');
      if (amountError) {
        res.status(400).json({ error: amountError });
        return;
      }
    }
    const updated = await updateDailyBonusTier(req.params.id, {
      threshold: req.body?.threshold,
      amount: req.body?.amount,
    });
    if (!updated) {
      res.status(404).json({ error: `Daily Team Bonus tier not found: ${req.params.id}` });
      return;
    }
    res.json(updated);
  } catch (err) {
    if (err instanceof DuplicateDailyBonusTierError) {
      res.status(409).json({ error: err.message });
      return;
    }
    next(err);
  }
});

router.delete('/:id', requireSuperadminOrPermission('manage_settings'), async (req, res, next) => {
  try {
    // The pool lookup needs at least one tier to mean anything -- refuse to delete the last one
    // rather than letting the daily bonus silently go permanently unearnable.
    const remaining = await countDailyBonusTiers();
    if (remaining <= 1) {
      res.status(400).json({ error: 'At least one Daily Team Bonus tier is required.' });
      return;
    }
    const deleted = await deleteDailyBonusTier(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: `Daily Team Bonus tier not found: ${req.params.id}` });
      return;
    }
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
