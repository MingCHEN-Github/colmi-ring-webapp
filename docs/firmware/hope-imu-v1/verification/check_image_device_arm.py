"""Independent ARM acquisition-state tests using explicitly mocked sensor I/O."""
from pathlib import Path
import hashlib,json,struct,sys
image_path=Path(sys.argv[1]);symbols_path=Path(sys.argv[2])
sys.argv=['check_image_core_arm.py',str(image_path),str(symbols_path)]
exec(Path(__file__).with_name('check_image_core_arm.py').read_text())
X=0x20001000;PORT=0x20002000;READ=0x92000;WRITE=0x92010;MILLIS=0x92020;SEND=0x92030
regs=bytearray(256);regs[15]=0x6c;regs[9]=4;regs[10]=6;regs[13]=0x40;regs[16]=0x4c;regs[18]=4;regs[20]=0x80
saved=regs[:];fifo=[];frames=[];now=0;fail_write=None;refuse_data=0;write_count=0
for target in (READ,WRITE,MILLIS,SEND):u.mem_write(target,b'\x70\x47')
u.mem_write(PORT,struct.pack('<IIIII',0,READ|1,WRITE|1,MILLIS|1,SEND|1))
def callback(uc,address,size,_):
 global now,fail_write,refuse_data,write_count
 if address==READ:
  reg=uc.reg_read(UC_ARM_REG_R1);data=uc.reg_read(UC_ARM_REG_R2);count=uc.reg_read(UC_ARM_REG_R3)
  if reg==0x3a and count==2:value=struct.pack('<H',len(fifo))
  elif reg==0x78 and count==7:value=fifo.pop(0)
  else:value=bytes(regs[reg:reg+count])
  assert len(value)==count;uc.mem_write(data,value);uc.reg_write(UC_ARM_REG_R0,1)
 elif address==WRITE:
  reg=uc.reg_read(UC_ARM_REG_R1);value=uc.reg_read(UC_ARM_REG_R2)&255;write_count+=1
  if fail_write==reg:uc.reg_write(UC_ARM_REG_R0,0);return
  regs[reg]=value
  if reg==10 and value==0:fifo.clear()
  uc.reg_write(UC_ARM_REG_R0,1)
 elif address==MILLIS:uc.reg_write(UC_ARM_REG_R0,now)
 elif address==SEND:
  address_data=uc.reg_read(UC_ARM_REG_R1);count=uc.reg_read(UC_ARM_REG_R2)
  assert count in(1,2)
  if count==2 and refuse_data:refuse_data-=1;uc.reg_write(UC_ARM_REG_R0,0);return
  frames.extend(bytes(uc.mem_read(address_data+index*16,16))for index in range(count));uc.reg_write(UC_ARM_REG_R0,1)
u.hook_add(UC_HOOK_CODE,callback)
def add_slot(slot_no,ticks):
 fifo.extend([bytes([tag(1,slot_no)])+struct.pack('<hhh',-1,2,-3),bytes([tag(2,slot_no)])+struct.pack('<hhh',4098,0,0),bytes([tag(4,slot_no)])+struct.pack('<IBB',ticks,0,0x44)])
call('hope_imu_device_init',X)
assert call('hope_imu_device_start',X,PORT)==1
assert regs[17]==0x4c and regs[9]==0x44 and regs[13]==0 and regs[20]==0
assert call('hope_imu_device_poll',X,PORT)==1 and frames==[]
now=200;assert call('hope_imu_device_poll',X,PORT)==1
assert len(frames)==1 and frames[0][0]==0xd1 and frames[0][14]==7
add_slot(0,1000);assert call('hope_imu_device_poll',X,PORT)==1
assert len(frames)==3 and frames[1][0:2]==b'\xd0\x10'and frames[2][0:2]==b'\xd0\x11'
assert struct.unpack_from('<I',frames[1],6)[0]==1000
refuse_data=1;add_slot(1,1385);assert call('hope_imu_device_poll',X,PORT)==1 and len(frames)==3
add_slot(2,1770);assert call('hope_imu_device_poll',X,PORT)==1 and len(frames)==5
assert struct.unpack_from('<I',frames[3],2)[0]==2 and frames[3][14]&8
for frame in frames:assert sum(frame[:15])&255==frame[15]
regs[17]=0;assert call('hope_imu_device_poll',X,PORT)==0
fail_write=16;assert call('hope_imu_device_stop',X,PORT)==0
assert u.mem_read(X+66,1)==b'\x01'and u.mem_read(X+69,1)==b'\x01'
assert call('hope_imu_device_poll',X,PORT)==0
fail_write=None;assert call('hope_imu_device_stop',X,PORT)==1
assert u.mem_read(X+66,1)==b'\0'and u.mem_read(X+69,1)==b'\0'
saved[0x42]=0xaa;assert regs==saved
regs[15]=0x44;write_count=0;assert call('hope_imu_device_start',X,PORT)==0 and write_count==0
report={'candidateImage':str(image_path),'candidateImageSha256':hashlib.sha256(image_path.read_bytes()).hexdigest(),'armFunctionCallsIncludingCoreChecks':calls,'uartFramesCaptured':len(frames),'checksPassed':['All core ARM-machine checks included','ARM callback ABI read/write/time/send functions exercised','Sensor setup and mandatory register readback','200ms warmup emits no fabricated samples','D1 then paired D0 hardware-time frames with valid checksums','TX refusal preserves sequence gap and TX-drop flag','External gyro config change rejected','Failed restoration retains active+pending state and blocks polling','Successful retry restores all saved registers except intentional timestamp reset','Alternative WHO_AM_I rejected before any sensor write'],'scope':'Core and device functions executed directly from exact candidate container bytes; mocked sensor ports, not candidate hook ownership or physical board.'}
Path(__file__).with_name('candidate-device-arm-report.json').write_text(json.dumps(report,indent=2)+'\n');print(json.dumps(report,indent=2))
