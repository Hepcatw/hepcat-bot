import { bot, peer } from "./sandbox.mjs";

export async function makeBridge(module) {
  const {createContextPromptBuilder} = module ?? await import("../../sidecars/gateway/lib/context-prompt.mjs");
  const ctx = createContextPromptBuilder({
    getSelfId:()=>bot, isAcpBackend:()=>true, resolveContextBudgets:cfg=>cfg,
    convSeenLogIds:new Map(),convSeenMemIds:new Map(),convSeenProfiles:new Map(),convSeenExtras:new Map(),
    restartNotifiedChats:new Set(),GATEWAY_STARTED_TIME_STR:"offline",
    MAX_RECENT_CONTEXT_LINES:5,MAX_MSG_CHARS:120,OWNER_MSG_CHARS:4000,
  });
  return (chatKey,text,uid=peer,opts={}) => {
    const [targetType,targetId] = chatKey.split(":");
    return ctx.buildBridgePrompt({
      chatKey,targetType,targetId,isOwner:false,ownerQQ:"99999999",convId:null,includePersona:true,
      items:[{senderId:uid,senderName:"小桥",text,messageId:"now"}], ...opts,
    });
  };
}
