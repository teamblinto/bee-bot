import { expect, it } from "vite-plus/test";

import { cleanHost, hostOf, parseCsv, readLogins } from "./vaultImport";

const read = (text: string, saved: { host: string; username: string }[] = []) => {
  const result = readLogins(text, saved);
  return result.kind === "logins" ? result : null;
};

it("parses quotes, commas, line breaks, escaped quotes, CRLF and a BOM", () => {
  expect(parseCsv('\uFEFFa,b\r\n"x, y","say ""hi"""\r\n"line\none",z\n')).toEqual([
    ["a", "b"],
    ["x, y", 'say "hi"'],
    ["line\none", "z"],
  ]);
  expect(parseCsv("a,b\n\n1,\n")).toEqual([
    ["a", "b"],
    ["1", ""],
  ]);
  expect(parseCsv('a,b\n"never closed,1\n')).toBeNull();
});

it.each([
  [
    "Chrome and Edge",
    "name,url,username,password,note\ngithub.com,https://github.com/login,alex@acme.dev,pw1,",
  ],
  [
    "Firefox",
    '"url","username","password","httpRealm","formActionOrigin","guid","timeCreated","timeLastUsed","timePasswordChanged"\n"https://github.com","alex@acme.dev","pw1",,"https://github.com","{1}","1","1","1"',
  ],
  [
    "Safari",
    "Title,URL,Username,Password,Notes,OTPAuth\ngithub.com (alex@acme.dev),https://github.com/,alex@acme.dev,pw1,,",
  ],
  [
    "1Password",
    '"Title","Url","Username","Password","OTPAuth","Favorite","Archived","Tags","Notes"\n"GitHub","https://github.com","alex@acme.dev","pw1","","false","false","",""',
  ],
  [
    "Bitwarden",
    "folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n,,note,A note,secret text,,0,,,,\n,,login,GitHub,,,0,https://github.com,alex@acme.dev,pw1,",
  ],
  [
    "LastPass",
    "url,username,password,totp,extra,name,grouping,fav\nhttp://sn,,,,a secure note,Note,,0\nhttps://github.com,alex@acme.dev,pw1,,,GitHub,,0",
  ],
  [
    "Dashlane",
    "username,username2,username3,title,password,note,url,category,otpSecret\nalex@acme.dev,,,GitHub,pw1,,https://www.github.com,,",
  ],
])("reads a %s export", (_vendor, text) => {
  expect(read(text)).toEqual({
    kind: "logins",
    logins: [{ host: "github.com", username: "alex@acme.dev", password: "pw1" }],
    skipped: 0,
  });
});

it("skips rows that aren't http(s) websites or have no password", () => {
  const result = read(
    [
      "url,username,password",
      "android://abc@com.example,me,pw",
      "ftp://files.example.com,me,pw",
      "chrome://settings,me,pw",
      "http://localhost:3000,me,pw",
      "https://example.com,me,",
      "http://shop.example.com:8080/login?next=1,me,pw",
      "example.org,me,pw",
    ].join("\n"),
  );
  expect(result?.logins.map((login) => login.host)).toEqual(["shop.example.com", "example.org"]);
});

it("skips logins already saved and repeats in the file", () => {
  const result = read(
    "url,username,password\nhttps://github.com,Alex@acme.dev,a\nhttps://github.com,alex@acme.dev,b\nhttps://linear.app,alex@acme.dev,c\nhttps://linear.app,other,d",
    [{ host: "linear.app", username: "alex@acme.dev" }],
  );
  expect(result?.logins.map(({ host, username }) => `${host} ${username}`)).toEqual([
    "github.com Alex@acme.dev",
    "linear.app other",
  ]);
  expect(result?.skipped).toBe(1);
});

it("calls a file without website and password columns unreadable", () => {
  expect(readLogins("just some notes\nmore notes", []).kind).toBe("bad");
  expect(readLogins("name,username,password\nGitHub,me,pw", []).kind).toBe("bad");
  expect(readLogins("", []).kind).toBe("bad");
  expect(read("url,username,password\n")).toEqual({ kind: "logins", logins: [], skipped: 0 });
});

it("saves hosts lowercased without protocol, path, port or www", () => {
  expect(cleanHost(" HTTPS://www.GitHub.com:443/login?x=1 ")).toBe("github.com");
  expect(hostOf("https://WWW.Notion.so/page")).toBe("notion.so");
  expect(hostOf("intranet")).toBeNull();
});
