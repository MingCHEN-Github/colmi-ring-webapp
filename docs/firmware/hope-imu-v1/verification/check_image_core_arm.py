"""Independent ARM-machine-code ABI and parser/encoder checks; no hardware."""
from pathlib import Path
import hashlib, itertools, json, struct, sys
from unicorn import Uc, UC_ARCH_ARM, UC_MODE_THUMB, UC_HOOK_CODE
from unicorn.arm_const import UC_ARM_REG_R0,UC_ARM_REG_R1,UC_ARM_REG_R2,UC_ARM_REG_R3,UC_ARM_REG_R4,UC_ARM_REG_R5,UC_ARM_REG_R6,UC_ARM_REG_R7,UC_ARM_REG_R8,UC_ARM_REG_R9,UC_ARM_REG_R10,UC_ARM_REG_R11,UC_ARM_REG_SP,UC_ARM_REG_LR,UC_ARM_REG_PC
path=Path(sys.argv[1])
symbols_path=Path(sys.argv[2])
u=Uc(UC_ARCH_ARM,UC_MODE_THUMB)
u.mem_map(0,0x100000);u.mem_map(0x20000000,0x40000)
image=path.read_bytes()
# Load exact candidate bytes using the independently established MCUboot map.
u.mem_write(0x10000,image[0x50:])
syms=json.loads(symbols_path.read_text())
SENTINEL=0x9ff00;STACK=0x2001ff00;P=0x20000000;D=0x20000100;R=0x20000200;A=0x20000300;B=0x20000400
u.mem_write(SENTINEL,b'\xfe\xe7');calls=0
u.hook_add(UC_HOOK_CODE,lambda uc,address,size,_:uc.emu_stop()if address==SENTINEL else None)
callee=[UC_ARM_REG_R4,UC_ARM_REG_R5,UC_ARM_REG_R6,UC_ARM_REG_R7,UC_ARM_REG_R8,UC_ARM_REG_R9,UC_ARM_REG_R10,UC_ARM_REG_R11]
def call(name,*args):
 global calls
 calls+=1
 u.reg_write(UC_ARM_REG_SP,STACK);u.reg_write(UC_ARM_REG_LR,SENTINEL|1)
 for index,reg in enumerate(callee):u.reg_write(reg,0xa0000000+index*0x111111)
 for reg,value in zip((UC_ARM_REG_R0,UC_ARM_REG_R1,UC_ARM_REG_R2,UC_ARM_REG_R3),args):u.reg_write(reg,value)
 u.emu_start(syms[name]|1,0,count=100000)
 assert u.reg_read(UC_ARM_REG_PC)==SENTINEL,('did not return',name)
 assert u.reg_read(UC_ARM_REG_SP)==STACK,('stack imbalance',name)
 for index,reg in enumerate(callee):assert u.reg_read(reg)==0xa0000000+index*0x111111,('callee register changed',name,index)
 return u.reg_read(UC_ARM_REG_R0)
def checksum(values):return bytes(values)+bytes([sum(values)&255])
record=struct.pack('<IIhhhhhhH2x',0xfedcba98,0xfffffffd,-32768,32767,-1,0,1,-12345,0x81a5)
u.mem_write(R,record);u.mem_write(A,b'\xaa'*16);u.mem_write(B,b'\xaa'*16)
call('hope_imu_encode_record',R,A,B)
expected_a=checksum(b'\xd0\x10'+struct.pack('<IIhhB',0xfedcba98,0xfffffffd,-32768,32767,0xa5))
expected_b=checksum(b'\xd0\x11'+struct.pack('<IhhhhB',0xfedcba98,-1,0,1,-12345,0x81))
assert bytes(u.mem_read(A,16))==expected_a
assert bytes(u.mem_read(B,16))==expected_b
metadata=struct.pack('<6B2xIHBx',0x6c,0x4c,0x4c,0x44,0x46,0x20,25000,104,7)
u.mem_write(R,metadata);call('hope_imu_encode_metadata',R,A)
assert bytes(u.mem_read(A,16))==checksum(b'\xd1\x01\x6c\x4c\x4c\x44\x46\x20'+struct.pack('<IHB',25000,104,7))
def tag(kind,slot):
 value=(kind<<3)|(slot<<1)
 return value|(value.bit_count()&1)
def feed(kind,slot,data):
 u.mem_write(D,data)
 return call('hope_imu_parser_feed',P,tag(kind,slot),D,R)
def slot(slot_no,ticks,order):
 values={1:struct.pack('<hhh',-7,8,-9),2:struct.pack('<hhh',10,-11,12),4:struct.pack('<IBB',ticks,0,0x44)}
 result=[feed(kind,slot_no,values[kind])for kind in order]
 assert result==[0,0,1],result
 return struct.unpack('<IIhhhhhhH2x',bytes(u.mem_read(R,24)))
call('hope_imu_parser_init',P)
for index,order in enumerate(itertools.permutations((1,2,4))):
 row=slot(index&3,1000+index*385,order)
 assert row==(index,1000+index*385,10,-11,12,-7,8,-9,32 if index==0 else 0),row
# Missing gyro across TAG_CNT wrap must never emit a substituted zero gyro.
call('hope_imu_parser_init',P)
for index in range(5):
 assert feed(4,index&3,struct.pack('<IBB',1000+index*385,0,0x44))==0
 assert feed(2,index&3,struct.pack('<hhh',0,0,4098))==0
row=slot(1,2925,(1,2,4));assert row[0]==0 and row[-1]&4
# Preserve clock+sequence wrap and repeated legitimate zero axis values.
call('hope_imu_parser_init',P);u.mem_write(P,struct.pack('<I',0xffffffff))
row=slot(0,0xffffff00,(4,2,1));assert row[0]==0xffffffff
row=slot(1,0x81,(2,1,4));assert row[0]==0 and row[-1]==0
report={'candidateImage':str(path),'candidateImageSha256':hashlib.sha256(path.read_bytes()).hexdigest(),'armFunctionCalls':calls,'checksPassed':['ARM EABI callee registers and stack preserved on every call','D0 two-part signed axes/sequence/timestamp/flags/checksums match independent wire fixture','D1 metadata bytes match independent fixture','all six FIFO channel orderings emit exactly once','missing channel across TAG_CNT wrap never fabricates a sample','uint32 sensor timestamp and sequence wrap preserved'],'scope':'Core functions executed directly from exact candidate container bytes in Unicorn; no physical ring or ownership/hook proof.'}
Path(__file__).with_name('candidate-core-arm-report.json').write_text(json.dumps(report,indent=2)+'\n')
print(json.dumps(report,indent=2))
