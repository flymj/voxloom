/** Bridge Runtime's repository-level JSON imports beside Bun's copied package.
 * Keep the installed core and Runtime source untouched; never replace an
 * operator-owned file, directory, or link that points at another checkout.
 */
import {lstatSync,statSync,realpathSync,readFileSync,mkdirSync,symlinkSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';

export interface RuntimeFixtureLinkOptions {
  projectRoot?:string;
  /** Same source override as scripts/build.ts; an empty value uses package.json. */
  runtimeSourceRoot?:string;
}
export interface RuntimeFixtureLinkResult {
  linkPath:string;
  fixtureDirectory:string;
  created:boolean;
}
const FIXTURES=['effects_view.json','readonly_view.json'] as const;

function runtimeRoot(projectRoot:string,override:string):string {
  if(override){
    const root=realpathSync(override);
    if(!statSync(join(root,'agent-core')).isDirectory())throw Error('Runtime source must contain an agent-core directory');
    return root;
  }
  const manifest=JSON.parse(readFileSync(join(projectRoot,'package.json'),'utf8')) as {dependencies?:Record<string,unknown>};
  const dependency=manifest.dependencies?.['@aerie/agent-core'];
  if(typeof dependency!=='string'||!dependency.startsWith('file:'))throw Error('@aerie/agent-core must declare a relative file: dependency');
  const declared=dependency.slice('file:'.length);
  if(!declared||isAbsolute(declared))throw Error('@aerie/agent-core file: dependency must use a nonempty relative path');
  const sourcePackage=realpathSync(resolve(projectRoot,declared));
  if(basename(sourcePackage)!=='agent-core'||!statSync(sourcePackage).isDirectory())throw Error('@aerie/agent-core file: dependency must point to the Runtime agent-core directory');
  return dirname(sourcePackage);
}

export function linkRuntimeFixtures(options:RuntimeFixtureLinkOptions={}):RuntimeFixtureLinkResult {
  const projectRoot=realpathSync(options.projectRoot??process.cwd());
  const sourceRoot=runtimeRoot(projectRoot,(options.runtimeSourceRoot??process.env.VOXLOOM_RUNTIME_SOURCE_ROOT??'').trim());
  const fixtureDirectory=realpathSync(join(sourceRoot,'migration_fixtures'));
  for(const name of FIXTURES){
    const file=join(fixtureDirectory,'data','intent_prospective',name);
    let regular=false;
    try{regular=lstatSync(file).isFile();}catch(error){throw new Error(`required Runtime fixture is unavailable: ${file}`,{cause:error});}
    if(!regular)throw Error(`required Runtime fixture must be a regular file: ${file}`);
  }
  const scope=join(projectRoot,'node_modules','@aerie');
  if(!statSync(join(scope,'agent-core')).isDirectory())throw Error('installed @aerie/agent-core is not a directory');
  const linkPath=join(scope,'migration_fixtures');
  let existing:ReturnType<typeof lstatSync>|undefined;
  try{existing=lstatSync(linkPath);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  if(existing){
    if(!existing.isSymbolicLink())throw Error(`existing Runtime fixture path is not a symlink; preserve and inspect it: ${linkPath}`);
    let target:string;
    try{target=realpathSync(linkPath);}catch(error){throw new Error(`existing Runtime fixture symlink cannot be resolved; preserve and inspect it: ${linkPath}`,{cause:error});}
    if(target!==fixtureDirectory)throw Error(`existing Runtime fixture symlink points at ${target}; expected ${fixtureDirectory}. Preserve and inspect ${linkPath}`);
    return {linkPath,fixtureDirectory,created:false};
  }
  mkdirSync(scope,{recursive:true});
  symlinkSync(fixtureDirectory,linkPath,'dir');
  return {linkPath,fixtureDirectory,created:true};
}

if(import.meta.main){
  try{linkRuntimeFixtures();}
  catch(error){console.error(`Runtime fixture bridge failed: ${error instanceof Error?error.message:String(error)}`);process.exitCode=1;}
}
