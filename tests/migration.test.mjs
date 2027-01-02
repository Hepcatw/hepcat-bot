import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isolate, bot, peer } from "./support/sandbox.mjs";

test("upgrade a legacy ledger with numeric bot replies and an existing opt-out", async t => {
  const room = "group:123456", optOut = "91000000";
  const {mem,db} = await isolate(t,{},base => {
    const old = new DatabaseSync(path.join(base,"qq-bot.sqlite"));
    old.exec(`
      CREATE TABLE memories(id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL,
        subject TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE chat_log(id INTEGER PRIMARY KEY AUTOINCREMENT, chat_key TEXT NOT NULL,
        sender_id TEXT NOT NULL, sender_name TEXT NOT NULL DEFAULT '', message_id TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE no_memory_users(user_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
      CREATE TABLE user_profiles(user_id TEXT PRIMARY KEY, nickname TEXT NOT NULL DEFAULT '',
        impression TEXT NOT NULL DEFAULT '', relationship TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
    `);
    old.prepare("INSERT INTO no_memory_users VALUES(?,1)").run(optOut);
    old.prepare("INSERT INTO user_profiles VALUES(?,'旧昵称','应忘掉','',1)").run(optOut);
    const memory = old.prepare("INSERT INTO memories(scope,subject,content,created_at) VALUES(?,?,?,1)");
    memory.run(room,"老成员","某件青花瓷器");
    memory.run("private:"+optOut,"拒绝记忆的成员","要忘掉的内容");
    const log = old.prepare("INSERT INTO chat_log(chat_key,sender_id,text,created_at) VALUES(?,?,?,1)");
    log.run(room,optOut,"不要记住我");
    log.run(room,bot,"收到，不要记住你");
    log.run(room,peer,"保留的内容");
    log.run(room,bot,"收到，保留");
    old.close();
  });
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
  assert.equal(mem.getUserProfile(optOut),null);
  assert.equal(mem.listAllMemories().length,1);
  const matches = mem.searchMemories({query:"青花瓷",allowedScopes:[room],strictMatch:true});
  assert.equal(matches[0].content,"某件青花瓷器");
  mem.setNoMemoryUser(optOut,false);
  const {getConversationContext}=await import("../shared/conversation-context.mjs");
  const context=accounts=>getConversationContext(db,{chatKey:room, cfg:{botQQ:bot,accounts},
    items:[{senderId:peer,text:"再见"}]});
  assert.deepEqual(context({}).history,[
    {role:"user",content:peer+"("+peer+"): 保留的内容"},
    {role:"assistant",content:"收到，保留"},
  ]);
  assert.deepEqual(context({[bot]:{},"91000001":{}}).history,[
    {role:"user",content:peer+"("+peer+"): 保留的内容"},
    {role:"assistant",content:"收到，保留"},
  ]);
  assert.deepEqual(getConversationContext(db,{chatKey:room, cfg:{botQQ:"91000001",accounts:{[bot]:{},"91000001":{}}},
    items:[{senderId:peer,text:"再见"}]}).history,[]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chat_log").get().n,4);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_chat_log").get().n,2);
});
