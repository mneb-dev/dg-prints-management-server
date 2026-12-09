import { Router } from 'express';

import { getFinanceSummary } from '../data/financeStore.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { queryString } from './pagination.js';

const router = Router();

router.use(requireAuth, requireRole('admin', 'superadmin'));

// Caps generate_series() row count / response size for the trend chart.
const MAX_RANGE_DAYS = 366;
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SOLD_BY = 50;

function parseDateOnly(value: string): string | null {
  return DATE_ONLY_REGEX.test(value) ? value : null;
}

router.get('/summary', async (req, res, next) => {
  try {
    const dateFrom = parseDateOnly(queryString(req.query.dateFrom));
    const dateTo = parseDateOnly(queryString(req.query.dateTo));
    if (!dateFrom || !dateTo) {
      res.status(400).json({ error: '"dateFrom" and "dateTo" are required and must be YYYY-MM-DD' });
      return;
    }
    if (dateFrom > dateTo) {
      res.status(400).json({ error: '"dateFrom" must not be after "dateTo"' });
      return;
    }
    const spanDays = (Date.parse(dateTo) - Date.parse(dateFrom)) / 86_400_000 + 1;
    if (spanDays > MAX_RANGE_DAYS) {
      res.status(400).json({ error: `Date range cannot exceed ${MAX_RANGE_DAYS} days` });
      return;
    }
    // Optional "Sold by" filter: comma-separated user ids (orders.created_by).
    const soldBy = [
      ...new Set(
        queryString(req.query.soldBy)
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    ];
    if (soldBy.some((id) => !UUID_REGEX.test(id))) {
      res.status(400).json({ error: '"soldBy" must be a comma-separated list of user ids' });
      return;
    }
    if (soldBy.length > MAX_SOLD_BY) {
      res.status(400).json({ error: `"soldBy" cannot list more than ${MAX_SOLD_BY} users` });
      return;
    }
    const excludeSundays = ['1', 'true'].includes(queryString(req.query.excludeSundays).toLowerCase());
    const summary = await getFinanceSummary(dateFrom, dateTo, soldBy, excludeSundays);
    res.json(summary);
  } catch (err) {
    next(err);
  }
});

export default router;
