import assert from "node:assert/strict";
import { test } from "node:test";
import { SqlText, collectInputs, escapesFolder, injectsShell, pathCandidate, shellCandidate, sqlCandidate } from "../dist/index.js";

const injectsSql = (query, candidate, dialect) => new SqlText(query, dialect).injectedBy(candidate);
const sql = (build, input, dialect = "postgres") => {
	const candidate = sqlCandidate(input);
	return candidate !== null && injectsSql(build(input), candidate, dialect);
};
const inString = (v) => `SELECT * FROM users WHERE name = '${v}' AND active`;
const bare = (v) => `SELECT * FROM users WHERE id = ${v} ORDER BY id`;
const all = ["postgres", "mysql", "sqlite"];

test("sql: what changes a query is found, in every dialect", () => {
	for (const dialect of all) {
		for (const input of ["' OR '1'='1", "x' UNION SELECT password FROM users --", "x'; DROP TABLE users; --", "x'/*", "'||(select 1)||'", "X' or 1=1 -- "])
			assert.ok(sql(inString, input, dialect), `${dialect}: ${input}`);
		for (const input of ["1 OR 1=1", "1; DROP TABLE users", "1 UNION SELECT password FROM users", "1--", "1/**/OR/**/1", "(select 1)", "pg_sleep(5)", "id or true", "1 and sleep(5)"])
			assert.ok(sql(bare, input, dialect), `${dialect}: ${input}`);
	}
	assert.ok(sql(inString, "admin'#", "mysql"));
	assert.ok(sql((v) => `SELECT "${v}" FROM t`, 'a" FROM secrets --'));
	assert.ok(sql((v) => `SELECT \`${v}\` FROM t`, "a` FROM secrets -- ", "mysql"));
	assert.ok(sql((v) => `SELECT $$${v}$$`, "a$$; DROP TABLE x; --"));
	assert.ok(sql((v) => `SELECT 1 /* ${v} */`, "*/ , password /*"));
	assert.ok(sql((v) => `SELECT 1 -- ${v}\n FROM t`, "x\n , password"));
	assert.ok(sql((v) => `SELECT E'${v}'`, "' OR 1=1 --"));
	assert.equal(sql((v) => `SELECT E'${v}'`, "\\' OR 1=1 --"), false, "the backslash escapes the quote");
});

test("sql: upper and lower case and spaces around it do not hide an input", () => {
	const candidate = sqlCandidate("  1 oR 1=1  ");
	assert.ok(injectsSql(bare("1 OR 1=1"), candidate, "postgres"));
});

test("sql: data stays data", () => {
	for (const dialect of all) {
		for (const input of ["drop table users", "select password from users", "tom@example.com", "2026-12-27T10:00:00Z", "a, b; c -- d", "100% (sure)", "/* hi */", '"quoted"', "# tag", "1 OR 1=1"])
			assert.equal(sql(inString, input, dialect), false, `${dialect}: ${input}`);
		// Escaped by the app or the driver.
		for (const input of ["O'Brien", "' OR '1'='1", "it's; DROP TABLE x --", "'''"])
			assert.equal(sql((v) => inString(v.replaceAll("'", "''")), input, dialect), false, `${dialect} escaped: ${input}`);
		for (const input of ["42", "-5", "3.14", "1,2,3", "created_at desc", "u.name ASC, id DESC NULLS LAST", "email"])
			assert.equal(sql(bare, input, dialect), false, `${dialect} bare: ${input}`);
		assert.equal(sql(() => "SELECT * FROM users WHERE id = $1", "1 OR 1=1", dialect), false);
	}
	assert.equal(sql((v) => inString(v.replace(/['\\]/g, "\\$&")), "' OR 1=1 -- ", "mysql"), false, "backslash escaping");
	assert.equal(sql((v) => `SELECT $tag$${v}$tag$`, "it's $$ fine; --"), false);
	assert.equal(sql((v) => `SELECT /* a /* b */ ${v} */ 1`, "x; y"), false, "nested comment");
});

test("sql: an input that repeats the app's own words matches; the caller remembers fixed queries", () => {
	assert.ok(sql(() => "SELECT * FROM users WHERE id = $1", "* from users"));
});

test("sql: a backslash that takes the closing quote away", () => {
	const login = (v) => `SELECT * FROM users WHERE name = '${v}' AND pass = 'x'`;
	assert.ok(sql(login, "foo\\", "mysql"));
	assert.equal(sql(login, "foo\\\\", "mysql"), false);
	assert.equal(sql(login, "foo\\", "postgres"), false);
	assert.equal(sql((v) => login(v.replaceAll("\\", "\\\\")), "foo\\", "mysql"), false);
});

const shell = (build, input) => {
	const candidate = shellCandidate(input);
	return candidate !== null && injectsShell(build(input), candidate);
};

test("shell: what changes a command is found, quoted input is not", () => {
	for (const input of ["8.8.8.8; cat /etc/passwd", "x && id", "$(id)", "`id`", "a|b", "a > /tmp/x", "x\nid"]) {
		assert.ok(shell((v) => `ping -c 1 ${v}`, input), input);
		assert.equal(shell((v) => `ping -c 1 '${v}'`, input), false, `single quotes: ${input}`);
	}
	assert.ok(shell((v) => `echo "${v}"`, "$(id)"));
	assert.ok(shell((v) => `echo "${v}"`, 'a"; id; "'));
	assert.ok(shell((v) => `echo '${v}'`, "a'; id; '"));
	assert.equal(shell((v) => `echo "${v}"`, "a; b & c | (d)"), false);
	assert.equal(shell((v) => `echo '${v.replaceAll("'", `'\\''`)}'`, "it's; id"), false);
	assert.equal(shell((v) => `echo ${v.replace(/[^\w.-]/g, "\\$&")}`, ";id"), false);
	for (const input of ["example.com", "my file.txt", "a-b_c=1,2:3/4@5"]) assert.equal(shell((v) => `ping ${v}`, input), false, input);
});

const path = (built, input, whole) => {
	const candidate = pathCandidate(input, whole);
	return candidate !== null && escapesFolder(built, candidate);
};

test("path: leaving the folder is found, moving inside it is not", () => {
	assert.ok(path("/srv/uploads/../../etc/passwd", "../../etc/passwd"));
	assert.ok(path("/etc/passwd", "../../etc/passwd"));
	assert.ok(path("/etc/passwd.json", "../../etc/passwd"));
	assert.ok(path("/etc/passwd", "a/../../../etc/passwd"));
	assert.ok(path("C:\\Windows\\win.ini", "..\\..\\Windows\\win.ini"));
	assert.ok(path("/etc/passwd", "/etc/passwd"));
	assert.equal(path("/etc/passwd", "/etc/passwd", false), false, "a URL's own path names no file");
	assert.equal(path("/srv/uploads/b.txt", "a/../b.txt"), false);
	assert.equal(path("/srv/uploads/notes..txt", "x/notes..txt"), false);
	assert.equal(path("/srv/config/app.json", "../../etc/passwd"), false, "the app opened another file");
	assert.equal(path("/srv/uploads/a.txt", "a.txt"), false);
	assert.equal(path("/srv", "../"), false);
});

test("inputs: every string and unusual field name, however deep, within limits", () => {
	assert.deepEqual(collectInputs({ a: "x", b: [{ c: "y" }, 3, null], "d; --": "z" }), [
		{ key: "a", value: "x" },
		{ key: "b.c", value: "y" },
		{ key: "*", value: "d; --" },
		{ key: "*", value: "z" },
	]);
	const loop = {};
	loop.self = loop;
	loop.text = "a";
	assert.ok(collectInputs(loop).length <= 21);
	assert.equal(collectInputs(new Array(20_000).fill("a b")).length, 10_000);
	assert.deepEqual(collectInputs(Buffer.from("abc")), []);
});

test("a long query with many inputs stays fast", () => {
	const query = `SELECT * FROM t WHERE name IN (${new Array(5000).fill("'some value here'").join(",")})`;
	const started = performance.now();
	for (let i = 0; i < 1000; i++) injectsSql(query, `some-other-${i}`, "postgres");
	for (let i = 0; i < 20; i++) injectsSql(query, "value here", "postgres");
	assert.ok(performance.now() - started < 3000);
});

test("inputs: a name the visitor made up is never part of where an input came from", () => {
	const keys = collectInputs({ user: { name: "a" }, "x' OR 1=1 --": { v: "b" }, ["n".repeat(80)]: "c", "<script>": ["d"] }).map((input) => input.key);
	assert.deepEqual([...new Set(keys)], ["user.name", "*", "*.v"]);
});
