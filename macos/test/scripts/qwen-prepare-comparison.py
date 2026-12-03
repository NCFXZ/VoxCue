"""Prepare pinned public source/tools/datasets inside an owned test directory."""
import hashlib, json, os, pathlib, shutil, subprocess, sys, tarfile, urllib.request

state_file=pathlib.Path(sys.argv[1]); state=json.loads(state_file.read_text());root=pathlib.Path(state['root'])
owner=json.loads((root/'.voxcue-test-owner.json').read_text())
assert root.name.startswith('voxcue-test-run-') and owner['kind']=='voxcue-test-run-'
os.kill(owner['pid'],0)
toolchain='1.94.0-aarch64-apple-darwin'
rustup=shutil.which('rustup') or str(pathlib.Path.home()/'.cargo/bin/rustup')
try:
    for tool in ['cargo','rustc']:
        state[tool]=subprocess.check_output([rustup,'which','--toolchain',toolchain,tool],text=True,stderr=subprocess.PIPE).strip()
except (OSError,subprocess.CalledProcessError) as error:
    raise SystemExit(f'Install user-level rustup and run: rustup toolchain install {toolchain} --profile minimal') from error
def download(url,dest,sha=None):
    if not dest.exists():
        with urllib.request.urlopen(url,timeout=90) as source,open(dest,'wb') as target:
            while data:=source.read(1024*1024):target.write(data)
    digest=hashlib.file_digest(open(dest,'rb'),'sha256').hexdigest()
    if sha:assert digest==sha,(dest,digest,sha)
    return digest
def extract(archive,dest):
    with tarfile.open(archive) as tar:
        for member in tar.getmembers():
            assert not member.name.startswith('/') and '..' not in pathlib.PurePosixPath(member.name).parts
        # Build inputs do not need repository agent configuration or symlinks.
        members=[member for member in tar.getmembers() if not member.issym() and not member.islnk() and '.agents' not in pathlib.PurePosixPath(member.name).parts]
        tar.extractall(dest,members=members,filter='data')
revision='41878a11cf338c59e13edc84bf4cb35f4b0f3ff6'
archive=root/'mlx-source.tar.gz'
state['mlxSourceSha256']=download(f'https://codeload.github.com/moona3k/mlx-qwen3-asr/tar.gz/{revision}',archive,'336b49ade0dcfb02126d66ef1eff1c51e09c08cb4b2e6a60f33745863c16559a')
if not pathlib.Path(state['source']).exists():
    extract(archive,root/'mlx-extract')
    (root/'mlx-extract'/f'mlx-qwen3-asr-{revision}').rename(state['source'])
state['mlxRevision']=revision
for repo,rev,dest in [('speech.cpp','a72f1bbedd50e293d5b3f4c2bf0fb44ec003227d','speech-cpp'),('ggml','a655cf6910770404213bc338e622cd82b08ca277','ggml-source')]:
    repo_path='nyosegawa/'+repo
    if not (root/dest).exists() and not (dest=='ggml-source' and (root/'speech-cpp/ggml/CMakeLists.txt').exists()):
        archive=root/(dest+'.tar.gz');download(f'https://codeload.github.com/{repo_path}/tar.gz/{rev}',archive)
        extract(archive,root/(dest+'-extract'))
        (root/(dest+'-extract')/(repo+'-'+rev)).rename(root/dest)
state['speechCpp']=str(root/'speech-cpp')
if (root/'ggml-source').exists():
    shutil.rmtree(root/'speech-cpp'/'ggml');shutil.move(str(root/'ggml-source'),str(root/'speech-cpp'/'ggml'))
state={**json.loads(state_file.read_text()),**state};state.pop('rustSha256',None)
state_file.write_text(json.dumps(state))
print('PINNED_SOURCES_READY',flush=True)
