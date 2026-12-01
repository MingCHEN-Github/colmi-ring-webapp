"""Independent final-container, exact patch-set and Thumb branch checks."""
from pathlib import Path
import hashlib,json,struct,sys
from elftools.elf.elffile import ELFFile
base_path,image_path,spec_path,symbols_path,elf_path=map(Path,sys.argv[1:])
base=base_path.read_bytes();raw=image_path.read_bytes();spec=json.loads(spec_path.read_text());symbols=json.loads(symbols_path.read_text());bias=0xffb0
assert hashlib.sha256(base).hexdigest()=='204b0b8cf9eb75a1c350cae6cd3ce35b4ad6dd74dee2774251e08cb7932873ec'
def inspect(data):
 assert data[:4]==bytes.fromhex('e5c3bd81')
 assert struct.unpack_from('<II',data,4)==(len(data)-0x50,len(data)-0x50)
 assert struct.unpack_from('<I',data,12)[0]==sum(data[0x50:])&0xffffffff
 assert struct.unpack_from('<I',data,0x50)[0]==0x96f3b83d
 start=0x50+struct.unpack_from('<H',data,0x58)[0];end=start+struct.unpack_from('<I',data,0x5c)[0]
 magic,length=struct.unpack_from('<HH',data,end);assert magic==0x6907 and end+length==len(data)
 entries={};p=end+4
 while p<len(data):
  tag,size=struct.unpack_from('<HH',data,p);assert tag not in entries;p+=4
  assert p+size<=len(data);entries[tag]=data[p:p+size];p+=size
 assert p==len(data) and entries[0x10]==hashlib.sha256(data[0x50:end]).digest()
 return start,end,entries
start,end,base_tlvs=inspect(base);new_start,new_end,tlvs=inspect(raw)
assert(start,end)==(new_start,new_end)
assert raw[0x50:start]==base[0x50:start] and raw[0x10:0x50]==base[0x10:0x50]
assert set(tlvs)=={0x10,1} and tlvs[1]==base_tlvs[1]
expected=bytearray(base[start:end]);covered=[];branches=[];patch_ids=[]
for patch in spec['patches']:
 va=int(patch['va'],0);off=va-bias
 if 'expect_fill'in patch:old=bytes([patch['expect_fill']])*patch['length']
 elif 'expect'in patch:old=bytes.fromhex(patch['expect'])
 else:old=patch['expect_ascii'].encode()
 if 'new_file'in patch:
  blob=(spec_path.parent/patch['new_file']).read_bytes();assert hashlib.sha256(blob).hexdigest()==patch['new_sha256']
  replacement=blob+bytes([patch['pad_byte']])*(len(old)-len(blob))
 elif 'new'in patch:replacement=bytes.fromhex(patch['new'])
 else:replacement=patch['new_ascii'].encode()
 assert len(old)==len(replacement) and base[off:off+len(old)]==old and raw[off:off+len(old)]==replacement
 assert start<=off<off+len(old)<=end
 assert not any(off<other_end and other_start<off+len(old)for other_start,other_end in covered)
 covered.append((off,off+len(old)));expected[off-start:off-start+len(old)]=replacement;patch_ids.append(patch['id'])
 if patch['id']in symbols and len(replacement)==4:
  h1,h2=struct.unpack('<HH',replacement);assert h1&0xf800==0xf000 and h2&0x9000==0x9000
  s=(h1>>10)&1;i1=1^((h2>>13)&1)^s;i2=1^((h2>>11)&1)^s
  offset=(s<<24)|(i1<<23)|(i2<<22)|((h1&0x3ff)<<12)|((h2&0x7ff)<<1)
  if s:offset-=1<<25
  destination=(va+4+offset)&0xffffffff;assert destination==symbols[patch['id']]&~1
  branches.append({'site':hex(va),'symbol':patch['id'],'destination':hex(destination),'link':bool(h2&0x4000)})
assert raw[start:end]==expected
assert raw.count(b'HOPE_Vimu1___261201\0')==1 and b'HOPE_Vdev____260709\0'not in raw[start:end]
# Protect the replacement FF source used by the redirected stock fill helper.
assert raw[0x10020-bias:0x10120-bias]==b'\xff'*256
with elf_path.open('rb')as f:
 elf=ELFFile(f)
 for name in('.data','.bss'):
  section=elf.get_section_by_name(name);assert section is None or section['sh_size']==0
 text=elf.get_section_by_name('.text');va=text['sh_addr'];data=text.data();assert raw[va-bias:va-bias+len(data)]==data
report={'candidateImage':str(image_path),'candidateImageSha256':hashlib.sha256(raw).hexdigest(),'specSha256':hashlib.sha256(spec_path.read_bytes()).hexdigest(),'elfSha256':hashlib.sha256(elf_path.read_bytes()).hexdigest(),'patchCount':len(patch_ids),'patchIds':patch_ids,'verifiedBranches':branches,'unsigned':True,'checksPassed':['Both wrapper lengths, additive sum and MCUboot digest recomputed independently','Only declared nonoverlapping expected-byte payload patches differ','All generated branch destinations independently decoded to linked symbols','Linked executable text bytes match exact candidate payload','No mutable .data/.bss in linked blob','Original header256FF replacement fill source unchanged','Exact distinct runtime identity and matching RF20 model preserved','Signature absent: this is not a signed OTA release'],'limits':['Does not establish physical board behavior or installed bootloader trust.','Ownership and flash-fill behavior require separate actual-image emulation results.']}
Path(__file__).with_name('candidate-layout-report.json').write_text(json.dumps(report,indent=2)+'\n');print(json.dumps(report,indent=2))
