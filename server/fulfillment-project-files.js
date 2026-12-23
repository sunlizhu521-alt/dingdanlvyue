import { fail } from '../../storage.js';
import { progressProjectKey, resolveProgressProject } from './fulfillment-engine.js';

// The original b2b pointer stays read-only. A project takes over its rows permanently
// on first upload, including after removal, so deleting a file cannot revive stale data.
export function initializeProjects(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ff_project_files (
      file_id INTEGER PRIMARY KEY, project_key TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL, project_name TEXT NOT NULL,
      active_version INTEGER REFERENCES fulfillment_versions(id), revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ff_project_versions (
      version INTEGER PRIMARY KEY REFERENCES fulfillment_versions(id),
      file_id INTEGER NOT NULL REFERENCES ff_project_files(file_id)
    );
    CREATE INDEX IF NOT EXISTS ff_versions_by_project ON ff_project_versions(file_id,version);
  `);
}

export function projectFiles(db) {
  return db.prepare(`SELECT p.file_id fileId,p.project_id projectId,p.project_name projectName,p.revision,
    v.id,v.filename,v.author,v.day,v.source,v.count,(v.content IS NOT NULL) AS original
    FROM ff_project_files p LEFT JOIN fulfillment_versions v ON v.id=p.active_version
    ORDER BY v.id DESC,p.file_id DESC`).all().map(({fileId,projectId,projectName,...v}) => ({
      fileId, projectId, projectName, current: v.id ? v : { revision: v.revision, count: 0 },
    }));
}

export function readProjects(db, files) {
  const projects = projectFiles(db);
  if (!projects.length) return;
  const excludedProjects = projects.map(({ projectId, projectName }) => ({ projectId, projectName }));
  files.b2b ||= [];
  for (const row of files.b2b) row.excludedProjects = excludedProjects;
  const read = db.prepare("SELECT rows_json FROM fulfillment_versions WHERE id=? AND slot='b2b'");
  for (const {projectId, projectName, current} of projects) {
    if (!current.id) continue;
    const fileProject = { projectId, projectName };
    for (const row of JSON.parse(read.get(current.id).rows_json)) {
      row.fileProject = fileProject;
      files.b2b.push(row);
    }
  }
}

function match(a, b) {
  if (a.projectId && b.projectId) return progressProjectKey(a) === progressProjectKey(b);
  return a.projectName && b.projectName && progressProjectKey({projectName:a.projectName}) === progressProjectKey({projectName:b.projectName});
}

function requiredFile(projects, fileId, revision) {
  const file = projects.find(p => p.fileId === fileId);
  if (!file) throw fail(404, '找不到指定的 2B 项目文件');
  if (revision !== undefined && file.current.revision !== revision) throw fail(409, '项目文件已变化，请刷新后重试');
  return file;
}

export function planProject(db, rows, input, overrides) {
  const projects = projectFiles(db);
  const replacing = input.fileId !== undefined;
  let target;
  if (replacing) {
    target = requiredFile(projects, Number(input.fileId), Number(input.revision));
    if (!target.current.id) throw fail(409, '项目文件已删除，请刷新后重新上传');
  }
  const {projectId = '', projectName = ''} = target || input;
  if ([projectId, projectName].some(value => typeof value !== 'string' || value.length > 160)) {
    throw fail(422, '项目编号和名称分别不能超过 160 个字');
  }
  const orders = db.prepare(`SELECT rows_json FROM fulfillment_active a
    JOIN fulfillment_versions v ON v.id=a.version WHERE a.slot='orders'`).get();
  const project = resolveProgressProject(JSON.parse(orders?.rows_json || '[]'), overrides, rows, {projectId, projectName});
  const matches = projects.filter(p => match(p, project));
  if (matches.length > 1) throw fail(422, '存在同名项目，请提供准确的项目编号');
  const existing = matches[0];
  if (target && target.fileId !== existing?.fileId) throw fail(422, '项目与所选文件不一致，请核对后重试');
  if (!target && existing?.current.id) throw fail(409, '本项目已有进度表，请在对应项目下选择「替换」');
  // A new upload after removal must not discard a known ID or split its history.
  if (existing) {
    project.projectId ||= existing.projectId;
    project.projectName ||= existing.projectName;
  }
  return { project, replacing, fileId: existing?.fileId, previous: existing?.current || {revision:0,count:0} };
}

export function saveProject(db, plan, version) {
  const {project, fileId} = plan;
  const values = [progressProjectKey(project), project.projectId, project.projectName, version];
  if (fileId) {
    db.prepare(`UPDATE ff_project_files SET project_key=?,project_id=?,project_name=?,active_version=?,
      revision=revision+1 WHERE file_id=?`).run(...values, fileId);
  } else {
    db.prepare(`INSERT INTO ff_project_files(project_key,project_id,project_name,active_version,revision,file_id)
      VALUES(?,?,?,?,1,?)`).run(...values, version);
  }
  db.prepare('INSERT INTO ff_project_versions(version,file_id) VALUES(?,?)').run(version, fileId || version);
}

export function projectHistory(db, id, versionSummary) {
  const file = requiredFile(projectFiles(db), id);
  const versions = db.prepare(`SELECT ${versionSummary} FROM fulfillment_versions v JOIN ff_project_versions p
    ON p.version=v.id WHERE p.file_id=? AND v.slot='b2b' ORDER BY v.id DESC`).all(id);
  return { current: file.current, versions };
}

export function changeProjectVersion(db, {fileId, revision, versionId}, remove) {
  if (!Number.isSafeInteger(revision)) throw fail(409, '请刷新后确认项目文件版本');
  const file = requiredFile(projectFiles(db), fileId, revision);
  if (remove) {
    if (!file.current.id) throw fail(409, '项目文件已删除');
  } else if (!Number.isSafeInteger(versionId) ||
      !db.prepare('SELECT 1 FROM ff_project_versions WHERE file_id=? AND version=?').get(fileId,versionId)) {
    throw fail(404, '该版本不属于所选项目');
  }
  db.prepare('UPDATE ff_project_files SET active_version=?,revision=revision+1 WHERE file_id=?')
    .run(remove ? null : versionId, fileId);
  return { slot:'b2b', fileId, versionId:remove ? file.current.id : versionId, project:file };
}
