const test = require("node:test");
const assert = require("node:assert/strict");

const Campaign = require("../src/modules/campaigns/Campaign.model");
const campaignService = require("../src/modules/campaigns/campaign.service");

test("campaign listing applies status filter and pagination", async () => {
  const originalFind = Campaign.find;
  const originalCountDocuments = Campaign.countDocuments;
  const calls = {};
  const campaigns = [{ slug: "shift-hcc-stageplay", status: "active" }];

  Campaign.find = (filter) => {
    calls.filter = filter;
    return {
      sort(sort) {
        calls.sort = sort;
        return this;
      },
      skip(skip) {
        calls.skip = skip;
        return this;
      },
      limit(limit) {
        calls.limit = limit;
        return this;
      },
      lean: async () => campaigns,
    };
  };
  Campaign.countDocuments = async (filter) => {
    calls.countFilter = filter;
    return 21;
  };

  try {
    const result = await campaignService.listCampaigns({
      status: " ACTIVE ",
      page: "2",
      limit: "10",
    });

    assert.deepEqual(calls.filter, { status: "active" });
    assert.deepEqual(calls.countFilter, { status: "active" });
    assert.deepEqual(calls.sort, { createdAt: -1 });
    assert.equal(calls.skip, 10);
    assert.equal(calls.limit, 10);
    assert.deepEqual(result, {
      campaigns,
      pagination: { page: 2, limit: 10, total: 21, totalPages: 3 },
    });
  } finally {
    Campaign.find = originalFind;
    Campaign.countDocuments = originalCountDocuments;
  }
});

test("campaign listing rejects unsupported status filters", async () => {
  await assert.rejects(
    campaignService.listCampaigns({ status: "archived" }),
    { statusCode: 400, message: "status must be one of: draft, active, paused, closed" },
  );
});
