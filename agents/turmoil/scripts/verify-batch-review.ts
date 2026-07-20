import assert from "node:assert/strict";
import {
  MAX_REVIEW_CANDIDATES,
  parseReviewCandidates,
} from "../src/memory/review.js";

const batch = parseReviewCandidates(`{
  "candidates": [
    {
      "action": "propose",
      "topicKey": "pricing_timing",
      "claim": "价差超过0.2时把马车派往高价侧",
      "constraints": "两侧均可售油",
      "rationale": "本局低价侧销量过高",
      "lessons": ["比价"],
      "validationSpec": {
        "category": "pricing_timing",
        "triggers": ["price_spread"],
        "complianceChecks": ["assign_higher_price"],
        "minPriceSpread": 0.2,
        "primaryMetric": {"name": "income", "direction": "increase"},
        "guardrail": {"name": "profit", "maxRegressionRatio": 0.1}
      }
    },
    {
      "action": "propose",
      "topicKey": "logistics_capacity",
      "claim": "产油后立即补充马车避免溢出",
      "constraints": "出现溢出风险时优先物流",
      "rationale": "罚款过高",
      "validationSpec": {
        "category": "logistics_capacity",
        "triggers": ["capacity_increased", "spill_risk"],
        "complianceChecks": ["logistics_response"],
        "primaryMetric": {"name": "spillageFine", "direction": "decrease"},
        "guardrail": {"name": "profit", "maxRegressionRatio": 0.1}
      }
    },
    {
      "action": "propose",
      "topicKey": "exploration_coverage",
      "claim": "首井前先扫三条竖带",
      "constraints": "与地图无关",
      "rationale": "漏探深层",
      "validationSpec": null
    },
    {
      "action": "propose",
      "topicKey": "cashflow_safety",
      "claim": "第四条应被截断",
      "constraints": "x",
      "rationale": "y",
      "validationSpec": null
    }
  ]
}`);

assert.equal(batch.length, 4);
assert.equal(batch.slice(0, MAX_REVIEW_CANDIDATES).length, 3);
assert.equal(batch[0]?.topicKey, "pricing_timing");
assert.equal(batch[2]?.validationSpec, undefined);

const legacy = parseReviewCandidates(`{
  "action": "propose",
  "topicKey": "pricing_timing",
  "claim": "旧格式单条假设",
  "constraints": "通用",
  "rationale": "兼容",
  "validationSpec": {
    "category": "pricing_timing",
    "triggers": ["price_spread"],
    "complianceChecks": ["assign_higher_price"],
    "minPriceSpread": 0.2,
    "primaryMetric": {"name": "income", "direction": "increase"}
  }
}`);
assert.equal(legacy.length, 1);
assert.equal(legacy[0]?.claim, "旧格式单条假设");

const empty = parseReviewCandidates(`{"candidates":[]}`);
assert.equal(empty.length, 0);

const none = parseReviewCandidates(`{"action":"none","claim":""}`);
assert.equal(none.length, 0);

const badSpec = parseReviewCandidates(`{
  "candidates": [
    {
      "action": "propose",
      "topicKey": "pricing_timing",
      "claim": "spec 与 topic 不一致应丢弃",
      "constraints": "x",
      "rationale": "y",
      "validationSpec": {
        "category": "logistics_capacity",
        "triggers": ["spill_risk"],
        "complianceChecks": ["logistics_response"],
        "primaryMetric": {"name": "spillageFine", "direction": "decrease"}
      }
    },
    {
      "action": "propose",
      "topicKey": "pricing_timing",
      "claim": "这条有效",
      "constraints": "x",
      "rationale": "y",
      "validationSpec": {
        "category": "pricing_timing",
        "triggers": ["price_spread"],
        "complianceChecks": ["assign_higher_price"],
        "minPriceSpread": 0.2,
        "primaryMetric": {"name": "income", "direction": "increase"}
      }
    }
  ]
}`);
assert.equal(badSpec.length, 1);
assert.equal(badSpec[0]?.claim, "这条有效");

console.log("batch review verification passed");
