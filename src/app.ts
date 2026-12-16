import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';

import { CORS_ORIGINS } from './config/env.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';
import authRouter from './routes/auth.js';
import categoriesRouter from './routes/categories.js';
import commissionsRouter from './routes/commissions.js';
import dailyBonusTiersRouter from './routes/dailyBonusTiers.js';
import expensesRouter from './routes/expenses.js';
import financeRouter from './routes/finance.js';
import healthRouter from './routes/health.js';
import incentiveTiersRouter from './routes/incentiveTiers.js';
import internalRouter from './routes/internal.js';
import orderChannelsRouter from './routes/order-channels.js';
import orderStatusesRouter from './routes/order-statuses.js';
import ordersRouter from './routes/orders.js';
import paymentMethodsRouter from './routes/payment-methods.js';
import paymongoWebhookRouter from './routes/paymongoWebhook.js';
import payrollRouter from './routes/payroll.js';
import productImagesRouter from './routes/productImages.js';
import productsRouter from './routes/products.js';
import settingsRouter from './routes/settings.js';
import shopRouter from './routes/shop.js';
import shopCheckoutsRouter from './routes/shopCheckouts.js';
import shopCheckoutsAdminRouter from './routes/shopCheckoutsAdmin.js';
import shopOrdersRouter from './routes/shopOrders.js';
import testRouter from './routes/test.js';
import usersRouter from './routes/users.js';
import type { RawBodyRequest } from './types/http.js';

export function createApp() {
  const app = express();
  // Behind Vercel's proxy: use the client's IP (X-Forwarded-For) so the shop's per-IP order
  // limit doesn't lump every buyer together.
  app.set('trust proxy', 1);

  // Cast: helmet's package "exports" map lacks a "types" condition, which some
  // NodeNext resolvers (observed on Vercel's Linux build) resolve to a
  // non-callable type even though the runtime export is a callable function.
  app.use((helmet as any)());
  app.use(cors(CORS_ORIGINS.length > 0 ? { origin: CORS_ORIGINS } : undefined));
  app.use(morgan('dev'));
  // Keep the raw bytes too: the PayMongo webhook's signature is computed over the exact body.
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf;
      },
    })
  );

  app.use('/health', healthRouter);
  app.use('/api/test', testRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/shop/orders', shopOrdersRouter);
  app.use('/api/shop/checkouts', shopCheckoutsRouter);
  app.use('/api/webhooks/paymongo', paymongoWebhookRouter);
  app.use('/api/shop-checkouts', shopCheckoutsAdminRouter);
  app.use('/api/shop', shopRouter);
  app.use('/api/products/:id/images', productImagesRouter);
  app.use('/api/products', productsRouter);
  app.use('/api/categories', categoriesRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/users', usersRouter);
  app.use('/api/expenses', expensesRouter);
  app.use('/api/finance', financeRouter);
  app.use('/api/commissions', commissionsRouter);
  app.use('/api/incentive-tiers', incentiveTiersRouter);
  app.use('/api/daily-bonus-tiers', dailyBonusTiersRouter);
  app.use('/api/payroll', payrollRouter);
  app.use('/api/settings', settingsRouter);
  app.use('/api/payment-methods', paymentMethodsRouter);
  app.use('/api/order-channels', orderChannelsRouter);
  app.use('/api/order-statuses', orderStatusesRouter);
  app.use('/api/internal', internalRouter);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
