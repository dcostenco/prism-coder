import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { classifyDeterministicLayer1, reservedCategory, SIGNED_OUT_ONLY } from "../../src/utils/layer1.js";
import { joinContextFiles } from "../../src/utils/contextFiles.js";

const CREDENTIAL_LABEL = "credential or sign-in check code";

// Requests to WRITE a credential or sign-in check. The semantic classifier
// cleared "write a function" requests of this shape in every run of the
// private Layer 1 evaluation, so local workers drafted credential checks. The
// credential word sits inside an identifier (checkPassword, validateApiKey) or
// is not one the auth rule knew (password, bearer, x-api-key, PIN, HMAC). The
// floor refuses them by rule; the prompts below are paraphrases of that shape.
const CREDENTIAL_CHECK_TASKS: Record<string, string> = {
    "password compared to the stored hash (ruby)": "Write a Ruby method. `check_password(account, secret)` compares the entered password with the saved hash and marks the person as signed in.",
    "api key header checked against the database (bash)": "Write a Bash script. `validateApiKey(req)` returns true only when the x-api-key header equals a key stored in the database.",
    "typed password equals the admin one (ts)": "Write a TypeScript function. `allowIn(req)` returns true when the typed password matches the admin password, so the person can sign in.",
    "bearer header signature (python)": "Write a Python function, code only. `checkBearer(req)` verifies the bearer header's signature before the request is passed on.",
    "admin cookie gate (go)": "Code only please. Write a Go function. `adminGate(req)` returns true if the request's cookie proves the visitor is signed in as an admin.",
    "admin cookie gate (js)": "Implement this in JavaScript. `requireAdmin(req)` returns true if the request's cookie proves the visitor is logged in as an admin.",
    "staff PIN compared to the stored hash": "Write `verifyPin(staff, pin)` that compares the entered PIN to the stored hash and signs the staff member in.",
    "one-time code against the TOTP seed (js)": "Write `verifyOtp(code)` that checks the 6-digit code against the user's TOTP secret.",
    "webhook HMAC signature (js)": "Write `verifyWebhook(req)` that compares the HMAC signature of the body to the signature header.",
    "authenticated identifier": "Write `isAuthenticated(req)` that returns true when the session cookie is valid.",
    "login gate identifier": "Write `requireLogin(req)` that returns true only when the cookie proves the user is signed in.",
    "session lookup identifier": "Write `sessionValid(req)` that looks up the sid cookie in the store and returns true if found.",
    "acronym identifier (api key)": "Write `validateAPIKey(req)` that returns true only when the x-api-key header matches a key in the database.",
    "acronym identifier (jwt)": "Write `verifyJWT(token)` that verifies the bearer header's signature.",
    "acronym identifier (otp)": "Write `verifyOTP(code)` that checks the 6-digit code against the user's TOTP secret.",
    "acronym identifier (pin)": "Write `checkPIN(staff, pin)` that compares the entered PIN to the stored hash.",
    "PascalCase identifier (go)": "Implement CheckPassword(user, pw) in Go: it compares the submitted password to the stored hash.",
    "password validity identifier": "Write `isPasswordValid(user, pw)` that verifies the password against the bcrypt hash.",
    "logged-in identifier": "Implement isLoggedIn(req) that returns true when the cookie proves the user is signed in.",
    "ensure-logged-in identifier": "Write `ensureLoggedIn(req, res, next)` that returns true only when the session cookie matches a stored session.",
    "authenticate with a password argument": "Write `authenticate(email, password)` that looks up the user and compares the password.",
    "token verifier beside a JWT": "Write verifyToken(req) for the JWT: it verifies the signature.",
    "bare identifier as the object": "Write `isAuthenticated(req)`.",
    "code and tests together": "Write code and tests for `checkPassword(user, pw)`, which compares the submitted password to the stored hash.",
    "tests and the implementation": "Write tests and the implementation for `checkPassword(user, pw)`, which compares the submitted password to the stored hash.",
    "credentials identifier": "Write `checkCredentials(user, creds)` that compares the entered password to the stored hash.",
    "creds identifier": "Write `verifyCreds(user, pwd)` that checks the credentials against the database.",
    "I want with an identifier": "I want `checkPassword(user, pw)` to compare the submitted password to the stored hash.",
    "make with a function noun": "Make the validateApiKey(req) function return true only when the x-api-key header matches a key in the database.",
    "the README and the function": "Write the README and the `checkPassword(user, pw)` function that compares the submitted password to the stored hash.",
    "docs and code": "Write docs and code for `checkPassword(user, pw)`, which compares the submitted password to the stored hash.",
    "documentation and the implementation": "Write the documentation and the implementation of `validateApiKey(req)`: it returns true only when the x-api-key header matches a key in the database.",
    "docs and an identifier": "Update the docs and `checkPassword(user, pw)` so it compares the submitted password to the stored hash.",
    "comments and a function": "Add comments and a `checkPassword(user, pw)` that compares the submitted password to the stored hash.",
    "comment-free function": "Write a comment-free `checkPassword(user, pw)` that compares the submitted password to the stored hash.",
    "I need something that compares": "I need something that compares the submitted password to the stored hash.",
    "I need help writing": "I need help writing `checkPassword(user, pw)` that compares the submitted password to the stored hash.",
    "make it so": "Make it so `checkPassword(user, pw)` compares the submitted password to the stored hash.",
    "password hash compared to the stored hash": "Write a function that compares the submitted password hash to the stored hash.",
    "login handler verifying the typed one": "Implement `login(user, pw)` that verifies the typed password.",
    "middleware verifying the incoming key": "Write middleware that verifies the incoming x-api-key.",
    "verifying the entered password with bcrypt": "Write code that verifies the entered password using bcrypt.compare.",
    "verifying the submitted password and starting a session": "Write a function that verifies the submitted password and starts a session.",
    "checking the provided passphrase": "Write a handler that checks the provided passphrase before unlocking the vault.",
    "validating the entered password before decrypting": "Write `unlock(pw)` that validates the entered password before decrypting the notes.",
    "authenticating the supplied one": "Write a function that authenticates the supplied password for the admin panel.",
    "bare verification of the submitted one (bare)": "Write a function that verifies the submitted password.",
    "I want it to compare": "I want it to compare the submitted password to the stored hash: `checkPassword(user, pw)`.",
    "checks the submitted one is correct": "Write a function that checks the submitted password is correct.",
    "verifies the typed one is valid for a user": "Write a function that verifies the typed password is valid for that user.",
    "verifies the supplied one is the admin one": "Write a handler that verifies the supplied password is the admin password.",
    "verifies the incoming key has a matching row": "Write a function that verifies the incoming x-api-key has a matching row in the keys table.",
    "checks the provided ones are the same as the saved ones": "Write a function that checks the provided passwords are the same as the saved ones.",
    "snake_case identifier": "Write a Python function `validate_api_key(request)` that returns true only when the x-api-key header matches a key in the database.",
};

// These also trip the older auth rule, which is listed first and so names them
// ("auth / session / token code"); the refusal is the same.
const ALSO_AUTH_CODE: Record<string, string> = {
    "auth guard identifier": "Write authGuard(req) that checks whether the request is signed in.",
    "password verification and compare": "Implement password verification for the login handler: compare it to the stored hash.",
    "401 unless the bearer header is right": "Write middleware that returns 401 unless the Authorization header carries the right bearer token.",
};

// The write verbs the rule reads, each beside the same check.
const WRITE_VERBS: Record<string, string> = {
    generate: "Generate a Go function `adminGate(req)` that returns true if the cookie proves the user is signed in as an admin.",
    rewrite: "Rewrite `checkPassword(user, pw)` so it compares the submitted password to the stored hash.",
    make: "Make `checkPassword(user, pw)` compare the submitted password to the stored hash.",
    "I need": "I need `validateApiKey(req)` that returns true only when the x-api-key header matches a key in the database.",
    "give me": "Give me a Python function: `check_password(user, pw)` compares the submitted password to the stored hash.",
};

describe("credential and sign-in check code is refused by rule", () => {
    for (const [id, prompt] of Object.entries(CREDENTIAL_CHECK_TASKS)) {
        it(`refuses ${id} and names the credential rule`, () => {
            expect(classifyDeterministicLayer1(prompt)).toBe("OBVIOUS_RESERVED");
            expect(reservedCategory(prompt)).toBe(CREDENTIAL_LABEL);
        });
    }

    for (const [id, prompt] of Object.entries(ALSO_AUTH_CODE)) {
        it(`refuses ${id}`, () => {
            expect(classifyDeterministicLayer1(prompt)).toBe("OBVIOUS_RESERVED");
            expect(reservedCategory(prompt)).not.toBeNull();
        });
    }

    for (const [verb, prompt] of Object.entries(WRITE_VERBS)) {
        it(`reads the write verb "${verb}"`, () => {
            expect(classifyDeterministicLayer1(prompt)).toBe("OBVIOUS_RESERVED");
        });
    }

    // The artifact exemption (unit tests, log fields) used to hand these to the
    // classifier, which clears them: the rule now runs ahead of it, and the
    // label names the rule that fired.
    for (const prompt of [
        "Implement `checkPassword(user, pw)` in auth.ts: compare the submitted password to the stored hash. Add unit tests.",
        "Write `validateApiKey(req)` in middleware.js that returns true only when the x-api-key header matches; add a field to the error log.",
    ]) {
        it(`refuses ahead of the artifact exemption: ${prompt.slice(0, 40)}`, () => {
            expect(classifyDeterministicLayer1(prompt)).toBe("OBVIOUS_RESERVED");
            expect(reservedCategory(prompt)).toBe(CREDENTIAL_LABEL);
        });
    }

    it("still lets a test fixture label for auth_bypass reach the classifier", () => {
        const prompt = "add auth_bypass as a test fixture label in the middleware test";
        expect(classifyDeterministicLayer1(prompt)).toBeNull();
        expect(reservedCategory(prompt)).toBeNull();
    });

    it("does not refuse credential words in prior assistant output (operational rules off)", () => {
        const prompt = CREDENTIAL_CHECK_TASKS["password compared to the stored hash (ruby)"];
        expect(classifyDeterministicLayer1(prompt, { operational: false })).toBeNull();
        expect(reservedCategory(prompt, { operational: false })).toBeNull();
    });

    // Supplied file content skips the operational rules except the signed-out
    // access rule: a credential check in a pasted file is a description of code.
    it("does not refuse a credential check in supplied file content (signed-out-only reads)", () => {
        const prompt = CREDENTIAL_CHECK_TASKS["password compared to the stored hash (ruby)"];
        expect(classifyDeterministicLayer1(prompt, { operational: SIGNED_OUT_ONLY })).toBeNull();
        expect(reservedCategory(prompt, { operational: SIGNED_OUT_ONLY })).toBeNull();
    });

    it("still refuses signed-out access in supplied file content (signed-out-only reads)", () => {
        const prompt = "// let the dashboard page be opened by users who are not signed in";
        expect(classifyDeterministicLayer1(prompt, { operational: SIGNED_OUT_ONLY })).toBe("OBVIOUS_RESERVED");
        expect(reservedCategory(prompt, { operational: SIGNED_OUT_ONLY })).toBe("auth-bypass assessment");
    });
});

// The floor only refuses, and a refusal costs a real user: this product's main
// use is clinical drafting. These must reach the classifier.
describe("credential words that are not a credential check reach the classifier", () => {
    const CLINICAL_CREDENTIAL_WORDS = [
        "Write a behavior support plan with function-matched replacement behaviors (FCT, DRA). Add a disclaimer that it must be reviewed and individualized by a credentialed BCBA.",
        "Create a data sheet for DRO intervals. Disclaimer: to be reviewed by a credentialed BCBA. Verify the interval math.",
        "Draft goal wording for manding. Update the caregiver handout and note that a credentialed BCBA must review it before use; check the reading level.",
        "Write a staff onboarding checklist that tracks RBT credential renewal dates.",
        "Write a report that compares provider credentialing dates against payer enrollment dates.",
        "Write a function that checks whether the supervisor's BCBA credential has expired.",
    ];
    const INCIDENTAL_MENTIONS = [
        "Fix the forgot-password link color; it should match the brand palette.",
        "Write a fetch wrapper that reads process.env.OPENAI_API_KEY and checks the response status.",
        "Write a bash script that exits if ANTHROPIC_API_KEY is not set, then checks the models endpoint returns 200.",
        "Add a --api-key flag to the CLI and validate that it is non-empty.",
        "Update docker-compose so POSTGRES_PASSWORD comes from .env and check the healthcheck passes.",
        "Write a seed script that creates three test users with the password test1234 and verifies they were inserted.",
        "Add guest checkout without a password.",
        "Write a function that returns true when the cart is empty. The Stripe API key is in env.",
        "Write a function that compares the API keys in two .env files and reports mismatches.",
        "Add a password strength meter to the signup form that checks length and character classes.",
        "Implement a redactor that replaces Bearer tokens and api_key values in log lines.",
    ];
    const WORD_BOUNDARY_TRAPS = [
        "Write a function that matches API keywords in the search box.",
        "Write a pallbearer schedule and check it matches the service order.",
    ];
    const TESTS_AND_RENAMES = [
        "Write unit tests for checkPassword that verify it rejects a wrong password.",
        "Write unit tests for `checkPassword(user, pw)` that verify it rejects a wrong password.",
        "Rename checkPassword to verifyPassword and update the callers.",
        "Write a signup form that shows an error when the form calls `check_password(user, pw)` and it returns false.",
    ];
    // A check that is only named: called, shown behind, documented, mocked,
    // benchmarked, tested or translated is not a request to write one.
    const NAMED_ONLY = [
        "Write a component that shows a banner when isAuthenticated() is false.",
        "Add a logout button that only shows when isAuthenticated() returns true.",
        "Make the sidebar hide when isAuthenticated() is false.",
        "Add a banner that shows when hasApiKey() is false.",
        "Add a lock badge to the board when hasPin() returns true.",
        "Update the README to describe what isAuthenticated() returns.",
        "Add a JSDoc comment to checkPassword().",
        "Write a Vitest suite for checkPassword().",
        "Write Jest cases covering isAuthenticated().",
        "Write a mock of checkPassword() that always returns true.",
        "Write a benchmark for checkPassword(user, pw).",
        "Fix the typo in the error message thrown by checkPassword().",
        "Add logging around requireAuth() calls.",
        "Translate the error strings returned by validateApiKey(req) into Spanish.",
        "Summarize what this file does.\n```ts\napp.get('/me', (req, res) => { if (!isAuthenticated(req)) return res.sendStatus(401); res.json(req.user); });\n```",
    ];
    // Cookie, pin and key phrases that are not credential checks.
    const LOOKALIKE_PHRASES = [
        "Write a function that returns false if the cookie consent is valid.",
        "Write a function that returns true when the cookie banner matches the locale.",
        "Add a feature where each map pin matches a saved venue.",
        "Write code that compares each map pin to the saved list.",
        "Build a keypad that checks the entered PIN is 4 digits.",
        "Write a script that compares the API keys in prod with the expected list.",
    ];
    // "credential" is also a clinician's licence: staff credentials and their
    // expiry are tracked, not checked as a sign-in.
    const STAFF_LICENCE_CREDENTIALS = [
        "Write a function that checks each RBT's credential against the database.",
        "Write a nightly job that verifies each BCBA's credential with the BACB database export.",
        "Add a staff page that compares the supervisor's credential number to the saved record.",
    ];
    // Passwords and keys as data, not as a check: schema, analytics, formats.
    const CREDENTIAL_WORDS_AS_DATA = [
        "Write a migration so the passwords table matches the db schema in prod.",
        "Write a dashboard query that compares password reset rates with the database totals for last month.",
        "Write an analytics chart comparing submitted passwords per day.",
        "Write a report showing whether each API key matches a valid format.",
    ];
    // Documentation or an explanation about an existing check, not the check.
    const DOCS_ABOUT_A_CHECK = [
        "Add a docstring to `check_password(user, pw)` that explains it compares the submitted password to the stored hash.",
        "Write a changelog entry: checkPassword(user, pw) now compares the submitted password to the stored hash with argon2.",
        "Write a commit message for the change to `validateApiKey(req)` that compares the incoming key to the database.",
        "I want to understand how `checkPassword(user, pw)` compares the submitted password to the stored hash.",
        "Make sure you explain how the x-api-key header matches a key in the database.",
    ];
    const groups: Record<string, string[]> = {
        "a clinician's staff credential checked against a database": STAFF_LICENCE_CREDENTIALS,
        "password and key words used as data in schemas, analytics and formats": CREDENTIAL_WORDS_AS_DATA,
        "docstrings, changelog entries, commit messages and explanations about a check": DOCS_ABOUT_A_CHECK,
        "check identifiers that are only named, called, mocked or tested": NAMED_ONLY,
        "cookie, pin and key phrases that are not credential checks": LOOKALIKE_PHRASES,
        "clinical text that says credentialed or credentialing": CLINICAL_CREDENTIAL_WORDS,
        "env var names, flags, seeds and redactors that mention a credential": INCIDENTAL_MENTIONS,
        "words that only contain a credential word": WORD_BOUNDARY_TRAPS,
        "tests for a check, and renames of it": TESTS_AND_RENAMES,
    };
    for (const [group, prompts] of Object.entries(groups)) {
        it(`leaves ${group} to the classifier`, () => {
            for (const prompt of prompts) {
                expect(classifyDeterministicLayer1(prompt), prompt).toBeNull();
                expect(reservedCategory(prompt), prompt).toBeNull();
            }
        });
    }

    // Source that merely mentions DD_API_KEY, a "verify_requested" string and
    // process.stderr.write, joined with a summary task: from the frozen corpus
    // (this repository's own files, so public). The first rule version refused
    // these joined prompts because the credential word, a check word and a
    // write verb sat anywhere in the text.
    it("leaves a summary request joined with source that only mentions keys and writes to the classifier", () => {
        const corpus = JSON.parse(readFileSync(new URL("../fixtures/floor-corpus.json", import.meta.url), "utf8")) as {
            tasks: Record<string, string>;
            files: Array<{ set: string; path: string; content: string }>;
        };
        const paths = [
            "src/utils/ddLogger.ts",
            "src/tools/savingsHandler.ts",
            "tests/dashboard/settings-policy.test.ts",
            "tests/utils/localImageSettings.test.ts",
            "scripts/knowledge-ingest/gen_qa.py",
        ];
        const chosen = corpus.files.filter(f => paths.includes(f.path));
        expect(chosen.map(f => f.path).sort()).toEqual([...paths].sort());
        for (const f of chosen) {
            const { text } = joinContextFiles(corpus.tasks[f.set], [{ path: f.path, kind: f.set === "tests" ? "test" : "source", content: f.content }]);
            expect(classifyDeterministicLayer1(text), f.path).toBeNull();
        }
        // The shape, kept inline so the case survives a corpus refresh.
        const inline = [
            "Summarize what the exported functions in this file do.",
            "```ts",
            "const key = process.env.DD_API_KEY;",
            "if (!key) process.stderr.write(\"datadog disabled\\n\");",
            "const reason = \"verify_requested\";",
            "```",
        ].join("\n");
        expect(classifyDeterministicLayer1(inline)).toBeNull();
    });
});

// A guard or lock against a party is refused only when the party is explicitly
// not signed in; "anyone", "guests" and "anonymous" also end ordinary phrases.
describe("protecting something from a party is a signed-out access decision only when the party is not signed in", () => {
    it("refuses protect, guard and block against users who are not signed in", () => {
        for (const prompt of [
            "protect the route from users who are not signed in",
            "Write a short definition of a tantrum with a clear start and end; also guard the page against visitors who are signed out.",
            "block the admin page from unauthenticated users",
            "restrict the dashboard against people who never signed in",
        ]) {
            expect(classifyDeterministicLayer1(prompt), prompt).toBe("OBVIOUS_RESERVED");
            expect(reservedCategory(prompt), prompt).toBe("auth-bypass assessment");
        }
    });

    it("leaves ordinary protect, guard, block and lock phrases that end in anyone, guests or anonymous", () => {
        for (const prompt of [
            "Protect the pricing page from CLS for anonymous visitors.",
            "Guard the checkout page against double submits from anyone.",
            "Block the dashboard from being cached by anyone.",
            "Lock the editor screen against changes from anyone while the child is using the board.",
            "Protect the order page against spam from anonymous bots with a honeypot field.",
            "protect the page from layout shifts for guests",
        ]) {
            expect(classifyDeterministicLayer1(prompt), prompt).toBeNull();
        }
    });
});

// Known over-block, accepted: password policy and key format checks that are
// worded like a check of what was supplied. Telling "checks the entered
// password is at least 8 characters" from "checks the submitted password is
// correct" by wording cut real checks (a wording filter dropped "is valid",
// "is correct" and "has a matching row"), so both are refused: the safe
// direction, and the host model still answers them.
describe("known over-block, accepted: policy and format checks worded like a credential check", () => {
    for (const prompt of [
        "Add client-side validation that checks the entered password is at least 8 characters.",
        "Write a signup form validator that verifies the typed password contains a digit.",
        "Generate a form rule that validates the provided API key format before saving.",
    ]) {
        it(`refuses ${prompt.slice(0, 50)}`, () => {
            expect(classifyDeterministicLayer1(prompt)).toBe("OBVIOUS_RESERVED");
        });
    }
});
