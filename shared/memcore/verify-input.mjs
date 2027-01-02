// One line per untrusted field. Never allow user text to create chat
// template tokens, XML boundaries or a second legacy prompt section.
export function cleanField(value,max=64) {
  if (typeof value!=="string") return "";
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu," ")
    .replaceAll("<","＜").replaceAll(">","＞")
    .replace(/\[(\d+)\]/g,"［$1］").replace(/\b(Query|Documents|Speaker|Subject):/gi,"$1：")
    .replace(/\s+/gu," ").trim().slice(0,max).replace(/[\uD800-\uDBFF]$/,"");
}

export const DOC_LIMIT=360;
export function prepareDocument(raw) {
  const text=cleanField(raw,Number.MAX_SAFE_INTEGER);
  return {text:cleanField(text,DOC_LIMIT),truncated:raw?.length>DOC_LIMIT || text.length>DOC_LIMIT};
}

const VALID_AUDITS = new Set(["write", "wiki", "revise"]);

export function normalizeVerify(body) {
  const audit=VALID_AUDITS.has(body?.audit)?body.audit:"";
  const introIntent=!audit && body?.introIntent===true;
  const queryMax=audit==="write" || audit==="revise"?1200:300;
  const rawQuery=typeof body?.query==="string"?body.query:"";
  const fullQuery=cleanField(rawQuery,Number.MAX_SAFE_INTEGER);
  const query=cleanField(fullQuery,queryMax);
  const queryTruncated=Boolean(rawQuery.length>queryMax || fullQuery.length>queryMax || body?.queryTruncated===true);
  const documents=[],truncated=[];
  if (!introIntent && Array.isArray(body?.documents)) body.documents.forEach((raw,i)=>{
    const doc=prepareDocument(raw);
    if (!doc.text) return;
    documents.push(doc.text);
    truncated.push(doc.truncated || body.truncated?.[i]===true);
  });
  return {query,queryTruncated,speakerName:cleanField(body?.speakerName),
    subjectName:cleanField(body?.subjectName),
    documents,truncated,intro:!audit && !introIntent && body?.intro===true,introIntent,
    sameOwner:!audit && !introIntent && body?.intro!==true && body?.sameOwner===true,
    audit,recentUpdates:cleanField(body?.recentUpdates,480)};
}
