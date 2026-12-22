// Run the setup script handed to the container with disposable paths. Never
// install OS packages or fetch dependencies in these tests.
export async function runtimeSetup(SourceCompute,runtimeDigest='a'.repeat(64)) {
  let script,env;
  const container={
    running:false,start(){this.running=true;},async setInactivityTimeout(){},
    getTcpPort:()=>({fetch:async()=>Response.json({runtimeDigest})}),
    async exec([command,,source],options) {
      if(command==='sh') {script=source;env=options.env;}
      return {output:async()=>({exitCode:0})};
    },
  };
  await new SourceCompute({container},{SOURCE_RUNTIME_SHA256:runtimeDigest,SOURCE_REPOSITORY_ID:'workshop',
    SOURCE_REPOSITORY_REMOTE:'https://example.invalid/workshop',SOURCE_RUNTIME:{get:async()=>({body:'archive'})}}).start();
  return {env,command:script.replaceAll('/opt/turnkey','./runtime').replaceAll('/tmp/turnkey-runtime.tgz','./archive.tgz')};
}
