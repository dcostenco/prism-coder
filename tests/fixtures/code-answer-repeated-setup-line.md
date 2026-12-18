```typescript
import { describe, expect, it } from "vitest";
import { activate, markMet, type Goal } from "../src/goals";

const draft: Goal = { id: "g1", title: "Request a break", status: "draft" };

describe("goals", () => {
    it("activates a draft goal", () => {
        expect(activate(draft).status).toBe("active");
    });
    it("marks an active goal met", () => {
        expect(markMet(activate(draft)).status).toBe("met");
    });
    it("throws when activating an active goal", () => {
        const goal = activate({ ...draft });
        expect(() => activate(goal)).toThrow();
    });
    it("throws when activating a met goal", () => {
        const goal = activate({ ...draft });
        expect(() => activate(markMet(goal))).toThrow();
    });
    it("throws when marking a draft goal met", () => {
        const goal = activate({ ...draft });
        expect(() => markMet({ ...draft })).toThrow();
    });
    it("throws when marking a met goal", () => {
        const goal = activate({ ...draft });
        expect(() => markMet(markMet(goal))).toThrow();
    });
    it("activate keeps id and title", () => {
        const goal = activate({ ...draft });
        expect(goal.id).toBe("g1");
        expect(goal.title).toBe("Request a break");
    });
    it("markMet keeps id and title", () => {
        const goal = activate({ ...draft });
        expect(markMet(goal).id).toBe("g1");
        expect(markMet(goal).title).toBe("Request a break");
    });
});
```
