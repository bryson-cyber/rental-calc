/** The furniture & setup cost typed on "Validate the Deal" drives every number that depends on it (it used to stay at $15,000 when buying). */
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import MaxPurchasePriceCalculator from "../client/src/components/MaxPurchasePriceCalculator";
import OfferPriceSuggester from "../client/src/components/OfferPriceSuggester";

(globalThis as { React?: unknown }).React = React;
const text = (element: React.ReactElement) => renderToStaticMarkup(element).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const deal = { projectedAnnualRevenue: 90_000, downPaymentPercent: 20, interestRate: 7, loanType: "conventional" as const };
const max = (startupCosts?: number) => text(React.createElement(MaxPurchasePriceCalculator, { ...deal, startupCosts }));
const offer = (startupCosts?: number) => text(React.createElement(OfferPriceSuggester, { ...deal, listingPrice: 350_000, startupCosts }));
const dollars = (words: string) => (words.match(/\$[\d,]+/g) ?? []).map((one) => Number(one.replace(/[$,]/g, "")));

describe("the setup cost entered on the form", () => {
  it("changes the most you can pay, and is named in the cash needed", () => {
    expect(max(15_000)).toContain("$15,000 setup");
    expect(max(25_000)).toContain("$25,000 setup");
    expect(max(25_000)).not.toContain("15,000");
    const [at15, at20, at25] = [15_000, 20_000, 25_000].map((cost) => dollars(max(cost))[0]!);
    // More cash in for the same return: a lower top price, by $5,000 x 12% over (12% x 23% + 1.7% + 80% x 7%) each time.
    expect(at15).toBeGreaterThan(at20!);
    expect(at20).toBeGreaterThan(at25!);
    expect(at15! - at20!).toBeCloseTo(5_000 * 0.12 / (0.12 * 0.23 + 0.017 + 0.056), -1);
  });
  it("changes the suggested offers", () => {
    expect(offer(20_000)).not.toBe(offer(15_000));
    expect(offer(25_000)).not.toBe(offer(20_000));
    expect(offer()).toBe(offer(15_000));
  });
  it("reaches the results page, the Full Report and nothing keeps its own $15,000", () => {
    const read = (file: string) => readFileSync(`client/src/${file}`, "utf8");
    const dashboard = read("components/TeslaDashboard.tsx");
    expect(dashboard).toContain("downPayment + closingCosts + furnitureCost");
    expect(dashboard.match(/startupCosts=\{furnitureCost\}/g)).toHaveLength(2);
    expect(dashboard).toContain("effectiveOccupancy, furnitureCost]);");
    expect(read("components/BuildFullReportButton.tsx")).toContain("startupCosts: startupCosts ?? 8000 + bedrooms * 4000");
    expect(read("pages/LeadMagnet.tsx")).toContain("startupCosts={furnitureCost.trim()");
    for (const file of ["MaxPurchasePriceCalculator", "OfferPriceSuggester"]) expect(read(`components/${file}.tsx`)).not.toMatch(/const startupCosts = 15000|\$15k/);
  });
});
