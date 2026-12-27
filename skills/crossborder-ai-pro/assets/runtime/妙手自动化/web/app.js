"use strict";

const byId = id => document.getElementById(id);
const key = byId("key");
const secret = byId("secret");
const save = byId("save");
const test = byId("test");
let saved = null;
let busy = false;

function message(text, error = false) {
  byId("feedback").textContent = text;
  byId("feedback").classList.toggle("error", error);
}

function refresh() {
  const dirty = secret.value !== "" || key.value !== (saved?.appKey || "");
  save.disabled = busy || !key.value.trim() || !secret.value.trim();
  test.disabled = busy || !saved?.configured || dirty;
  key.disabled = secret.disabled = busy;
  if (saved) {
    byId("state").textContent = dirty ? "待保存" : saved.configured ? "已保存" : "待填写";
    byId("state").classList.toggle("saved", saved.configured && !dirty);
  }
}

function showSaved(state) {
  saved = state;
  key.value = state.appKey;
  secret.value = "";
  secret.type = "password";
  byId("reveal").textContent = "显示";
  byId("reveal").setAttribute("aria-pressed", "false");
  if (state.configured) {
    secret.placeholder = "已安全保存，填写新密钥可更换";
    byId("hint").textContent = "测试连接将使用已保存的凭据。更换时请填写对应的 AppSecret。";
  }
}

async function request(path, data) {
  const options = data === undefined ? {} : {
    method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(data)
  };
  const result = await fetch(path, options);
  const payload = await result.json();
  if (!result.ok) throw new Error(payload.error || "本地服务暂时无法完成请求。");
  return payload;
}

async function run(action) {
  if (busy) return;
  busy = true;
  refresh();
  try {
    await action();
  } catch (error) {
    message(error instanceof TypeError ? "无法连接本地服务，请重新启动妙手工作台。" : error.message, true);
  } finally {
    busy = false;
    refresh();
  }
}

byId("settings").addEventListener("submit", event => {
  event.preventDefault();
  if (save.disabled) return;
  run(async () => {
    message("正在保存…");
    const state = await request("/api/settings", {appKey: key.value, appSecret: secret.value});
    showSaved(state);
    message("密钥已保存，可以测试连接。");
  });
});
test.addEventListener("click", () => run(async () => {
  message("正在向妙手查询店铺列表…");
  const result = await request("/api/test", {});
  message(result.message, !result.ok);
}));
byId("reveal").addEventListener("click", event => {
  const visible = secret.type === "password";
  secret.type = visible ? "text" : "password";
  event.currentTarget.textContent = visible ? "隐藏" : "显示";
  event.currentTarget.setAttribute("aria-pressed", String(visible));
});
for (const input of [key, secret]) input.addEventListener("input", () => { message(""); refresh(); });
run(async () => {
  try {
    showSaved(await request("/api/settings"));
  } catch (error) {
    byId("state").textContent = "读取失败";
    throw error;
  }
});
