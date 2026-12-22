#define WIN32_LEAN_AND_MEAN
#define NAPI_VERSION 8
#include <uv.h>
#include <aclapi.h>
#include <node_api.h>
#include <memory>
#include <string>

namespace {
struct AutoHandle {
  HANDLE h = INVALID_HANDLE_VALUE;
  ~AutoHandle() { if (h && h != INVALID_HANDLE_VALUE) CloseHandle(h); }
};

struct Pending {
  AutoHandle pipe, event;
  napi_env env = nullptr;
  static void shutdown(void* data) {
    auto p = static_cast<Pending*>(data);
    p->env = nullptr;
    p->cancel();
  }
  OVERLAPPED op{};
  HANDLE wait = nullptr;
  bool pending = false;
  bool connected = false;
  napi_threadsafe_function notify = nullptr;

  void cancel() {
    if (env) {
      napi_remove_env_cleanup_hook(env,shutdown,this);
      env = nullptr;
    }
    if (wait) {
      UnregisterWaitEx(wait, INVALID_HANDLE_VALUE);
      wait = nullptr;
    }
    if (pending) {
      DWORD bytes;
      CancelIoEx(pipe.h, &op);
      GetOverlappedResult(pipe.h, &op, &bytes, TRUE);
      pending = false;
    }
    if (pipe.h != INVALID_HANDLE_VALUE) {
      CloseHandle(pipe.h);
      pipe.h = INVALID_HANDLE_VALUE;
    }
    if (event.h && event.h != INVALID_HANDLE_VALUE) {
      CloseHandle(event.h);
      event.h = INVALID_HANDLE_VALUE;
    }
    if (notify) {
      napi_release_threadsafe_function(notify, napi_tsfn_abort);
      notify = nullptr;
    }
  }
  ~Pending() { cancel(); }
};

bool exact(PACL acl, PSID user) {
  void *raw = nullptr;
  if (!acl || !IsValidAcl(acl) || acl->AceCount != 1 || !GetAce(acl,0,&raw)) return false;
  auto ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
  return ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE &&
         !ace->Header.AceFlags && ace->Mask == FILE_ALL_ACCESS &&
         EqualSid(&ace->SidStart, user);
}

bool verify(HANDLE pipe, PSID user) {
  PACL acl = nullptr;
  PSECURITY_DESCRIPTOR sd = nullptr;
  if (GetSecurityInfo(pipe, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION, nullptr, nullptr,
                      &acl, nullptr, &sd) != ERROR_SUCCESS) return false;
  SECURITY_DESCRIPTOR_CONTROL control{};
  DWORD revision;
  bool ok = GetSecurityDescriptorControl(sd,&control,&revision) &&
            (control & SE_DACL_PROTECTED) && exact(acl,user);
  LocalFree(sd);
  return ok;
}

bool create(Pending& p, const wchar_t* path, bool first, bool child = false) {
  AutoHandle token;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.h)) return false;
  alignas(TOKEN_USER) BYTE info[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE];
  DWORD size;
  if (!GetTokenInformation(token.h,TokenUser,info,sizeof(info),&size)) return false;
  PSID user = reinterpret_cast<TOKEN_USER*>(info)->User.Sid;
  alignas(ACL) BYTE buf[sizeof(ACL)+sizeof(ACCESS_ALLOWED_ACE)+SECURITY_MAX_SID_SIZE];
  auto acl = reinterpret_cast<PACL>(buf);
  SECURITY_DESCRIPTOR sd;
  if (!InitializeAcl(acl,sizeof(buf),ACL_REVISION) ||
      !AddAccessAllowedAce(acl,ACL_REVISION,FILE_ALL_ACCESS,user) ||
      !InitializeSecurityDescriptor(&sd,SECURITY_DESCRIPTOR_REVISION) ||
      !SetSecurityDescriptorDacl(&sd,TRUE,acl,FALSE) ||
      !SetSecurityDescriptorControl(&sd,SE_DACL_PROTECTED,SE_DACL_PROTECTED)) return false;
  SECURITY_ATTRIBUTES attrs{sizeof(SECURITY_ATTRIBUTES),&sd,child ? TRUE : FALSE};
  DWORD flags = PIPE_ACCESS_DUPLEX | (child ? 0 : FILE_FLAG_OVERLAPPED);
  if (first) flags |= FILE_FLAG_FIRST_PIPE_INSTANCE;
  p.pipe.h = CreateNamedPipeW(path,flags,PIPE_TYPE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                             child ? 1 : PIPE_UNLIMITED_INSTANCES,65536,65536,0,&attrs);
  if (p.pipe.h == INVALID_HANDLE_VALUE || !verify(p.pipe.h,user)) return false;
  if (child) return true;
  p.op.hEvent = p.event.h = CreateEventW(nullptr,TRUE,FALSE,nullptr);
  if (!p.event.h) return false;
  if (ConnectNamedPipe(p.pipe.h,&p.op)) p.connected = true;
  else {
    DWORD err = GetLastError();
    if (err == ERROR_IO_PENDING) p.pending = true;
    else if (err == ERROR_PIPE_CONNECTED) p.connected = true;
    else return false;
  }
  return !p.connected || SetEvent(p.event.h);
}

void CALLBACK ready(void* ctx, BOOLEAN) {
  auto p = static_cast<Pending*>(ctx);
  napi_call_threadsafe_function(p->notify,nullptr,napi_tsfn_nonblocking);
}

void deliver(napi_env env,napi_value cb,void* ctx,void*) {
  auto p = static_cast<Pending*>(ctx);
  if (!env || !cb || !p->notify) return;
  DWORD bytes;
  int fd = -1;
  if (p->connected || GetOverlappedResult(p->pipe.h,&p->op,&bytes,FALSE)) {
    p->pending = false;
    fd = uv_open_osfhandle(p->pipe.h);
    if (fd >= 0) p->pipe.h = INVALID_HANDLE_VALUE;
  }
  p->cancel();
  napi_value arg, receiver;
  napi_create_int32(env,fd,&arg);
  napi_get_undefined(env,&receiver);
  napi_call_function(env,receiver,cb,1,&arg,nullptr);
}

using Ref = std::shared_ptr<Pending>;
void release(napi_env, void* v, void*) { delete static_cast<Ref*>(v); }
napi_value stop(napi_env env,napi_callback_info info) {
  void* data;
  napi_get_cb_info(env,info,nullptr,nullptr,nullptr,&data);
  (*static_cast<Ref*>(data))->cancel();
  return nullptr;
}

napi_value openPipe(napi_env env,napi_callback_info info) {
  napi_value args[3], label, close;
  size_t count = 3, n;
  char16_t name[96]{};
  bool first = false;
  napi_get_cb_info(env,info,&count,args,nullptr,nullptr);
  const std::u16string prefix = u"\\\\.\\pipe\\cosyee-";
  if (count != 3 || napi_get_value_string_utf16(env,args[0],name,96,&n) != napi_ok ||
      n != prefix.size()+36 || std::u16string(name,prefix.size()) != prefix ||
      std::u16string(name+prefix.size(),36).find_first_not_of(u"0123456789abcdef-") != std::u16string::npos ||
      napi_get_value_bool(env,args[1],&first) != napi_ok) {
    napi_throw_error(env,nullptr,"Invalid ACP pipe"); return nullptr;
  }
  auto p = std::make_shared<Pending>();
  napi_valuetype kind;
  if (napi_typeof(env,args[2],&kind) != napi_ok || (kind != napi_function && kind != napi_null)) {
    napi_throw_error(env,nullptr,"Invalid pipe callback"); return nullptr;
  }
  if (kind == napi_null) {
    if (!first || !create(*p,reinterpret_cast<const wchar_t*>(name),true,true)) {
      napi_throw_error(env,nullptr,"Secure child pipe creation or DACL verification failed"); return nullptr;
    }
    napi_value value;
    if (napi_create_int64(env,reinterpret_cast<intptr_t>(p->pipe.h),&value) != napi_ok) return nullptr;
    p->pipe.h = INVALID_HANDLE_VALUE; // Ownership transfers to the job HANDLE_LIST owner.
    return value;
  }
  if (!create(*p,reinterpret_cast<const wchar_t*>(name),first)) {
    napi_throw_error(env,nullptr,"Secure ACP pipe creation or DACL verification failed"); return nullptr;
  }
  napi_create_string_utf8(env,"secure ACP",NAPI_AUTO_LENGTH,&label);
  auto retained = std::make_unique<Ref>(p);
  if (napi_create_threadsafe_function(env,args[2],nullptr,label,1,1,retained.get(),release,
        p.get(),deliver,&p->notify) != napi_ok) {
    napi_throw_error(env,nullptr,"ACP callback failed"); return nullptr;
  }
  retained.release();
  auto state = std::make_unique<Ref>(p);
  if (napi_create_function(env,"cancel",NAPI_AUTO_LENGTH,stop,state.get(),&close) != napi_ok ||
      napi_add_finalizer(env,close,state.get(),release,nullptr,nullptr) != napi_ok) {
    p->cancel();
    napi_throw_error(env,nullptr,"ACP close failed"); return nullptr;
  }
  state.release();
  if (napi_add_env_cleanup_hook(env,Pending::shutdown,p.get()) != napi_ok) {
    p->cancel();
    napi_throw_error(env,nullptr,"ACP cleanup failed"); return nullptr;
  }
  p->env = env;
  if (!RegisterWaitForSingleObject(&p->wait,p->event.h,ready,p.get(),INFINITE,WT_EXECUTEONLYONCE)) {
    p->cancel();
    napi_throw_error(env,nullptr,"ACP wait failed"); return nullptr;
  }
  return close;
}
}
NAPI_MODULE_INIT() {
  (void)exports;
  napi_value open;
  napi_create_function(env,"open",NAPI_AUTO_LENGTH,openPipe,nullptr,&open);
  return open;
}
