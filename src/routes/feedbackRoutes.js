import { Router } from "express";
import { authorize } from "../middleware/authMiddleware.js";
import {
  createRemark,
  createTopic,
  deleteRemark,
  deleteTopic,
  listPeople,
  listRemarks,
  listTopics,
  updateTopic,
} from "../controllers/feedbackController.js";

// Positive & Negative — App Admin / SuperAdmin manage it; MD / CEO may look (GET)
const router = Router();
router.use((req, res, next) =>
  req.method === "GET"
    ? authorize("Admin", "SuperAdmin", "Leadership")(req, res, next)
    : authorize("Admin", "SuperAdmin")(req, res, next)
);

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.get("/topics", wrap(listTopics));
router.post("/topics", wrap(createTopic));
router.put("/topics/:id", wrap(updateTopic));
router.delete("/topics/:id", wrap(deleteTopic));
router.get("/people", wrap(listPeople));
router.get("/remarks", wrap(listRemarks));
router.post("/remarks", wrap(createRemark));
router.delete("/remarks/:id", wrap(deleteRemark));

export default router;
