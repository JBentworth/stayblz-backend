import { Router, type NextFunction, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { stallRentalsOn } from "../lib/features";
import {
  StallRentalError,
  createRental,
  getRental,
  listRentals,
  lookupMember,
  recordPayment,
  updateRental,
} from "../lib/stallRentals";

const router = Router();
const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

router.use(requireAuth);
router.use((_req: Request, res: Response, next: NextFunction) => (stallRentalsOn() ? next() : hidden(res)));

const me = (req: AuthenticatedRequest) => req.user;

function sendError(res: Response, error: unknown) {
  if (error instanceof StallRentalError) return !!res.status(error.status).json({ error: error.message, code: error.code });
  return false;
}

router.get(
  "/",
  asyncRoute(async (req, res) => {
    try {
      res.json(await listRentals(me(req as AuthenticatedRequest).id));
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  }),
);

router.get(
  "/lookup",
  asyncRoute(async (req, res) => {
    try {
      res.json(await lookupMember(req.query.email));
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  }),
);

router.post(
  "/",
  asyncRoute(async (req, res) => {
    try {
      res.status(201).json(await createRental(me(req as AuthenticatedRequest).id, req.body ?? {}));
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  }),
);

router.get(
  "/:id",
  asyncRoute(async (req, res) => {
    try {
      res.json(await getRental(me(req as AuthenticatedRequest).id, req.params.id));
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  }),
);

router.patch(
  "/:id",
  asyncRoute(async (req, res) => {
    try {
      res.json(await updateRental(me(req as AuthenticatedRequest).id, req.params.id, req.body ?? {}));
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  }),
);

router.post(
  "/:id/link",
  asyncRoute(async (req, res) => {
    try {
      res.json(await updateRental(me(req as AuthenticatedRequest).id, req.params.id, req.body ?? {}));
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  }),
);

router.post(
  "/:id/payments",
  asyncRoute(async (req, res) => {
    try {
      res.status(201).json(await recordPayment(me(req as AuthenticatedRequest).id, req.params.id, req.body ?? {}));
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  }),
);

export default router;
