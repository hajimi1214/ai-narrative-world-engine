"""Create the Tidal Echo setting, continuity contracts and approved 12-chapter plan.

This script performs local API writes only. It does not invoke a model provider or
create manuscript prose. It refuses to run when the project has manuscript content
or an active run, while preserving empty branch shells from a failed first attempt.
"""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
from typing import Any
import sys
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


WORKSPACE = Path(os.environ.get(
    "TIDAL_ECHO_WORKSPACE_ROOT",
    str(Path(os.environ["LOCALAPPDATA"]) / "AI Narrative World Engine" / "phase07-runs" / "tidal-echo"),
)).resolve()
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
API_BASE = os.environ.get("PHASE07_LOCAL_API_BASE_URL", "http://127.0.0.1:8002").rstrip("/")
FOUNDATION_VERSION = "tidal-echo-foundation-v6"

STORY_SEED = (
    "2062年9月，海上现代城市栖潮城迎来百年重现概率级别的超级风暴“青鳞”。"
    "刚进入潮汐预警系统“潮镜”值班组的校准工程师林遥，在半小时内收到三条彼此矛盾的警报。"
    "其中一份记录的生成时间比潮镜正式投运早二十年。她沿着被改写的城市档案追查一场旧风灾、"
    "七座人工信标和一群幸存者，逐渐发现母亲与已故父亲都被卷入那段被删去的历史。"
    "这是关于有限预测、人为选择、公共信任和如何保存证据的原创科幻悬疑故事。"
)

CHARACTERS = [
    {
        "key": "lin_yao",
        "name": "林遥",
        "age": 27,
        "role": "主角，潮镜系统的校准工程师",
        "profile": {
            "age": 27,
            "occupation": "潮汐与海堤传感器校准工程师",
            "public_reputation": "认真、擅长追踪数据来源，不喜欢在结论未核实前对外发言",
            "background": "父亲林知远在2042年灰汐夜后被登记为失踪并推定遇难。她七岁时只记得母亲带她经过七盏方位灯。",
            "knowledge_boundary": "开篇不知道2042年的七灯联络链、父亲最后去向、母亲删除过的名单，也不知道三条警报为何矛盾。",
        },
        "personality": {"strengths": ["耐心", "能承认数据不确定"], "flaws": ["把可追溯性当作信任的替代品", "压力下容易独自承担"], "contradiction": "她要求别人给证据，却迟迟没有问母亲自己的记忆。"},
        "core_values": ["证据可追溯", "不要拿居民承担未经说明的风险"],
        "boundaries": ["不把推测写成已证实的灾情", "不公开未经同意的幸存者身份"],
        "goals": {"external": "查明三条警报的来源，给外环居民一条可执行路线", "internal": "把技术责任和个人责任分开面对"},
        "current_state": {"location": "潮镜调度中心", "status": "新任值班校准工程师"},
        "physical_state": {"condition": "长期轮班后的轻微睡眠不足"},
        "emotional_state": {"opening": "警觉、克制，听到父亲名字时短暂失去节奏"},
        "abilities": ["校准潮位传感器", "比较模型版本和时间戳", "在值班压力下维持操作记录"],
        "voice_profile": {"sentence_rhythm": "短句、先说测量结果再说判断", "diction": "少用比喻，不把概率说成确定", "stress_change": "疲劳时会重复确认数字"},
        "relationships": {"林静": "母女亲近但共同回避2042年", "方岑": "尊重他的档案经验，不接受没有来源说明的断言", "许峤": "认可他的现场判断，警惕他隐藏系统变更", "段祺": "信任其对设备的直觉，要求他说明维修记录", "乔雯": "依赖她把技术语言翻成居民能执行的指令"},
        "secrets": [],
        "narrative_relevance": {"pov": "SOLE_THIRD_PERSON_LIMITED", "arc": "从只相信可量化记录，成长为同时保护事实和证人"},
    },
    {
        "key": "lin_jing",
        "name": "林静",
        "age": 53,
        "role": "林遥的母亲，旧港务无线电与潮位值班员",
        "profile": {"age": 53, "occupation": "海事气象档案修复顾问", "background": "2042年灰汐夜在旧港务无线电台值班。灾后离开一线。", "knowledge_boundary": "知道七灯联络链和幸存者名单的删改缘由；不知道2062年热修复的全部技术细节。"},
        "personality": {"strengths": ["在混乱中照顾具体的人", "能区分证词和记录"], "flaws": ["用沉默保护家人", "习惯替他人决定什么可以公开"], "contradiction": "她守护幸存者隐私的方式也让女儿无法核对事实。"},
        "core_values": ["幸存者有权决定是否被公开", "记录不能替代亲历者"],
        "boundaries": ["不公开未同意者姓名", "不替已故者编造遗言"],
        "goals": {"external": "阻止风暴前把未核实的旧档案当成唯一撤离方案", "internal": "告诉女儿自己当年的删名行为及其代价"},
        "current_state": {"location": "栖潮城南环社区", "status": "退休档案顾问"},
        "physical_state": {"condition": "右手腕旧伤，长时间书写会发酸"},
        "emotional_state": {"opening": "平静表面下的戒备"},
        "abilities": ["识别旧港务无线电格式", "组织避险互助"],
        "voice_profile": {"sentence_rhythm": "温和但简短，常用反问确认对方是否准备好", "diction": "生活化，不使用技术术语"},
        "relationships": {"林遥": "深爱女儿，却因沉默失去信任", "方岑": "旧值班搭档", "许峤": "曾与他父亲争论旧事故责任"},
        "secrets": [],
        "narrative_relevance": {"arc": "说明保护隐私和篡改公共结论之间的界线"},
    },
    {
        "key": "fang_cen",
        "name": "方岑",
        "age": 58,
        "role": "旧港务档案馆保管员，灰汐夜的无线电记录整理者",
        "profile": {"age": 58, "occupation": "市档案馆海事资料保管员", "background": "2042年时38岁，参与整理七灯联络链的纸带和磁带。", "knowledge_boundary": "记得旧记录的物理格式，但缺少被移交部门扣留的命令日志。"},
        "personality": {"strengths": ["细致", "承认记忆会有误差"], "flaws": ["把保管等同于不解释", "害怕再次伤害幸存者"], "contradiction": "他保存所有纸带，却把目录留成一段空白。"},
        "core_values": ["保留原件", "标注来源与不确定性"],
        "boundaries": ["没有同意不得公布幸存者身份"],
        "goals": {"external": "保存原始档案并让其不被风暴应急流程误用", "internal": "承认自己当年没有阻止官方报告采用删节版"},
        "current_state": {"location": "旧港务档案馆", "status": "档案馆夜班负责人"},
        "physical_state": {"condition": "听力轻度受损，依赖纸面时间码"},
        "emotional_state": {"opening": "谨慎、疲惫"},
        "abilities": ["识别电报码和潮汐纸带", "维护来源链"],
        "voice_profile": {"sentence_rhythm": "先报档号，再解释意义", "diction": "精确，常说‘这只能证明……’"},
        "relationships": {"林遥": "欣赏她核对来源的习惯", "林静": "旧搭档，因档案删名而疏远", "段祺": "依赖其修复旧设备"},
        "secrets": [],
        "narrative_relevance": {"arc": "从保管真相转向为真相提供可审计的公共来源"},
    },
    {
        "key": "xu_qiao",
        "name": "许峤",
        "age": 41,
        "role": "潮镜应急值班副主任，负责发布预警",
        "profile": {"age": 41, "occupation": "城市应急调度副主任", "background": "负责将潮镜的风险输出转换为分区行动命令。", "knowledge_boundary": "知道自己批准过2062年热修复，不知道旧档案实为人工七灯信号。"},
        "personality": {"strengths": ["行动果断", "重视现场后果"], "flaws": ["为减少恐慌而隐藏系统分歧", "容易替居民接受风险"], "contradiction": "他要求别人负责，却先把热修复藏在签字记录里。"},
        "core_values": ["命令必须可执行", "避免居民收到互相矛盾的指令"],
        "boundaries": ["不签署没有执行路径的空泛预警"],
        "goals": {"external": "在强风登陆前形成一条可执行且可复核的撤离命令", "internal": "承认压平不确定性也会制造危险"},
        "current_state": {"location": "潮镜调度中心", "status": "当班副主任"},
        "physical_state": {"condition": "健康，持续盯屏后有眼疲劳"},
        "emotional_state": {"opening": "急于获得单一答案"},
        "abilities": ["城市应急调度", "资源排序", "签发分区命令"],
        "voice_profile": {"sentence_rhythm": "命令短、条件句明确", "diction": "使用区号、时限和责任人"},
        "relationships": {"林遥": "倚重她的数据审计能力，但不愿让她控制发布窗口", "乔雯": "信任其社区沟通能力", "林静": "受旧事故责任争论影响"},
        "secrets": [],
        "narrative_relevance": {"arc": "从掩盖分歧以求效率，到公开不确定性并共同承担选择"},
    },
    {
        "key": "duan_qi",
        "name": "段祺",
        "age": 32,
        "role": "外环潜水检修员，维护七号潮标与防潮闸门",
        "profile": {"age": 32, "occupation": "外环水下结构检修员", "background": "熟悉城市扩建前后防潮设施的实体状态。", "knowledge_boundary": "知道七号潮标最近读数迟滞，但不知道旧联络链如何使用它。"},
        "personality": {"strengths": ["现场判断强", "愿意承担危险工作"], "flaws": ["不信任远程指挥", "常把求助看成失职"], "contradiction": "他宁愿自己下水，也不愿把设备风险写进维护报告。"},
        "core_values": ["先确认设备实体状态", "同伴不应被当成可替换资源"],
        "boundaries": ["不得在没有第二人复核时单独打开闸门"],
        "goals": {"external": "修复七号潮标并确认北向坡道是否仍可通行", "internal": "学会把现场不确定性及时交给调度中心"},
        "current_state": {"location": "外环七号潮标维修舱", "status": "检修值班"},
        "physical_state": {"condition": "旧肩伤，水下作业时间受限"},
        "emotional_state": {"opening": "讥讽、警惕"},
        "abilities": ["水下检修", "手动读取旧潮尺", "评估闸门结构风险"],
        "voice_profile": {"sentence_rhythm": "短句，先讲触感和设备声音", "diction": "口语化、少解释"},
        "relationships": {"林遥": "尊重她承认数据不足的时刻", "方岑": "合作修复旧潮标", "乔雯": "通过无线电互相校验现场信息"},
        "secrets": [],
        "narrative_relevance": {"arc": "从单人承担风险转为共享测量和救援责任"},
    },
    {
        "key": "qiao_wen",
        "name": "乔雯",
        "age": 36,
        "role": "外环社区应急联络员，负责把预警转成居民行动",
        "profile": {"age": 36, "occupation": "栖潮城外环社区联络员", "background": "负责照护区、避难点和听障居民的通知链。", "knowledge_boundary": "知道居民对过去预警失信，不知道旧档案内容。"},
        "personality": {"strengths": ["善于听取居民选择", "能准确追踪通知是否送达"], "flaws": ["面对不确定信息时容易拖延"], "contradiction": "她讨厌空洞广播，却希望等到绝对确定才开口。"},
        "core_values": ["每条预警都必须有居民可执行的下一步", "不能漏掉无法通过手机收到消息的人"],
        "boundaries": ["不得把未验证路线描述为安全"],
        "goals": {"external": "建立一条可以口头、灯号和步行引导同时传达的分区通知", "internal": "接受诚实表达不确定性比沉默等待更负责任"},
        "current_state": {"location": "南环社区联络站", "status": "预警联络值班"},
        "physical_state": {"condition": "健康"},
        "emotional_state": {"opening": "耐心被互相冲突的广播消磨"},
        "abilities": ["社区应急组织", "无障碍通知", "核对路线是否有人实际到达"],
        "voice_profile": {"sentence_rhythm": "先问听众现在在哪里，再给一步行动", "diction": "具体地点和时间，不用系统缩写"},
        "relationships": {"林遥": "把技术结论变成居民能理解的问题", "许峤": "要求他为每条命令给出复核时间", "段祺": "互相确认外环路线"},
        "secrets": [],
        "narrative_relevance": {"arc": "让城市的风险沟通从统一广播转向可回执的多通道联络"},
    },
]

WORLD_ENTITIES = [
    {"key": "city", "entity_type": "CITY", "name": "栖潮城", "profile": {"setting": "建于外海玄武岩浅脊和人工消波环上的现代化海上城市", "districts": ["内环", "外环", "旧港务区", "北脊"], "population": "约四十万人", "infrastructure": "分段浮式平台、海堤、潮汐能站和高架步行网络", "storm_rule": "不同片区的安全等级与疏散路径不同，不能用单一全城命令替代分区风险"}},
    {"key": "tide_mirror", "entity_type": "SYSTEM", "name": "潮镜预警系统", "profile": {"commissioned_at": "2062-09-17 00:00+08:00", "purpose": "整合潮位、风场、堤坝传感器和疏散调度模型", "limits": ["不预测确定未来", "每条警报必须带模型版本、数据时点和置信度", "分区结果来自不同模型时不得伪装为一致意见", "海况通信延迟时使用人工复核"], "known_issue": "历史档案迁移可能将旧港务人工信号映射为系统警报类型", "initial_public_alarm_records": [{"alarm_id":"A-611","district":"外环","model_version":"TIDE-11","generated_at":"2062-09-17T06:10:00+08:00","observation_cutoff":"2062-09-17T06:10:00+08:00","recommendation":"在07:00前分批转移到北脊集合点","signature_status":"present"},{"alarm_id":"B-204","district":"外环与南环交界","model_version":"FLOW-04","generated_at":"2062-09-17T06:12:00+08:00","observation_cutoff":"2062-09-17T05:50:00+08:00","recommendation":"先原地等待20分钟并复核闸门潮位","signature_status":"present"},{"alarm_id":"C-OLD","district":"外环","model_version":"LEGACY-07","generated_at":"2042-09-17T06:10:00+08:00","observation_cutoff":"unknown","recommendation":"现场复核北向水尺后再选择路线","signature_status":"missing","historical_origin":"not yet established"}]}},
    {"key": "old_archive", "entity_type": "LOCATION", "name": "旧港务档案馆", "profile": {"setting": "保留纸带潮位计、磁带语音和人工交接簿的半地下库房", "constraint": "旧磁带只读复制，原件的物理时间码与迁移时间分开记录"}},
    {"key": "beacon_seven", "entity_type": "LOCATION", "name": "七号潮标维修舱", "profile": {"setting": "外环防波堤上的旧式机械潮标，现代传感器装在原始刻度盘外侧", "constraint": "风暴期间潜水检修一次不超过十分钟，需要水面观察员确认"}},
    {"key": "north_ridge", "entity_type": "LOCATION", "name": "北脊旧信号塔与坡道", "profile": {"setting": "通往内环高地的旧维护坡道，城市扩建后仍可步行但未列入常规疏散路线", "constraint": "承载能力有限，必须分批单向通行并现场检查"}},
    {"key": "control_center", "entity_type": "LOCATION", "name": "潮镜调度中心", "profile": {"setting": "栖潮城内环的应急调度室，值班台保留人工签发终端", "constraint": "重大外发预警必须由值班副主任与社区联络员双重回执"}},
    {"key": "gray_tide", "entity_type": "HISTORY", "name": "2042年灰汐夜", "profile": {"date": "2042-09-17", "official_record": "超常潮位与堤坝迟滞叠加，官方事故报告称没有可验证的提前信号", "locked_truth": "七灯联络链曾用人工潮标和无线电发出北向疏散信号；档案姓名后被删节", "narrative_rule": "正式正文只有在剧情场景揭示后才能把锁定真相写成角色已知事实"}},
]

THREADS = [
    {"key": "warning", "title": "三条互相矛盾的警报", "type": "MAIN", "status": "OPEN", "weight": 10.0, "goal": "确定每条警报的输入版本、适用片区和可执行动作", "progress": 0.0, "state": {"open_questions": ["哪条警报对应当前观测", "为何聚合器没有显示模型版本差异"], "resolution_condition": "能解释三条警报的分歧并发布有回执的分区行动"}},
    {"key": "gray_tide", "title": "灰汐夜被删去的记录", "type": "SUB", "status": "OPEN", "weight": 8.0, "goal": "分开还原原始信号、幸存者隐私删节和官方事故报告改写", "progress": 0.0, "state": {"reveal_schedule": {"ch3": "旧档案的物理时间码", "ch4": "七灯人工联络链", "ch8": "母亲删名的原因", "ch9": "林知远的信号与结局"}}},
    {"key": "north_ridge", "title": "北脊路线能否承载撤离", "type": "SUB", "status": "OPEN", "weight": 7.0, "goal": "在不把未知路段说成安全的前提下验证北脊坡道", "progress": 0.0, "state": {"requirements": ["潮标复核", "分批单向通行", "社区回执", "现场撤回条件"]}},
]

FORESHADOWS = [
    {"id": "F01", "plant_chapter": 1, "plant": "三条警报的来源签名分别少一个版本字段", "payoff_chapter": 7, "payoff": "它们来自不同数据快照，并非同一系统给出的三次结论"},
    {"id": "F02", "plant_chapter": 1, "plant": "旧记录的物理时间码停在2042年9月17日", "payoff_chapter": 4, "payoff": "时间码来自当年纸带潮标与人工无线电，不是潮镜穿越式生成"},
    {"id": "F03", "plant_chapter": 2, "plant": "合并日志缺少一个十一分钟的接收窗", "payoff_chapter": 7, "payoff": "热修复在时钟未对齐时压平了不一致快照"},
    {"id": "F04", "plant_chapter": 3, "plant": "林静听到七短一长的敲击后立刻停止说话", "payoff_chapter": 8, "payoff": "这是旧七灯联络节奏，她当年参与过值班"},
    {"id": "F05", "plant_chapter": 3, "plant": "磁带目录里有一页只留下订孔而没有姓名", "payoff_chapter": 8, "payoff": "林静应幸存者请求删去九个身份，没有删除信号内容"},
    {"id": "F06", "plant_chapter": 5, "plant": "许峤签字的热修复只改变分歧展示，不改变底层模型", "payoff_chapter": 7, "payoff": "他为了避免恐慌隐藏了模型不一致，必须公开承认"},
    {"id": "F07", "plant_chapter": 6, "plant": "七号潮标每隔十一分钟才回报一次", "payoff_chapter": 10, "payoff": "旧潮标与新传感器错位，制造了当前外环风险判断分歧"},
    {"id": "F08", "plant_chapter": 6, "plant": "段祺的维修单有一条未签收的水下巡检", "payoff_chapter": 10, "payoff": "他曾因肩伤独自延后检修，必须公开承担设备风险"},
    {"id": "F09", "plant_chapter": 4, "plant": "林遥记得父亲留下的黄铜七号卡扣", "payoff_chapter": 9, "payoff": "卡扣属于旧信号塔的手动继电器，父亲当年值守七号线"},
    {"id": "F10", "plant_chapter": 8, "plant": "方岑坚持原件与删节副本分柜保存", "payoff_chapter": 12, "payoff": "公开审计只发布经同意的证词，原件由独立档案托管"},
]

CHAPTERS = [
        {"number": 1, "title": "三张警报", "arc_number": 1, "summary": "林遥在潮镜值班台收到三条互相冲突的分区警报，并发现其中一条显示的生成时间早于系统投运二十年。", "objective": "建立警报矛盾、风暴时限与旧时间戳悬念。", "conflict": "许峤要求尽快选一条指令，林遥坚持先核验来源，外环社区已开始询问该往哪里走。", "location": "潮镜调度中心", "time_anchor": "2062-09-17 06:10至07:00", "start_state": {"storm":"青鳞预计当晚进入外环", "tide_mirror":"投运日首班压力测试", "lin_yao":"刚接手校准台", "visible_alarm_records":[{"alarm_id":"A-611","model_version":"TIDE-11","recommended_action":"在07:00前分批转移到北脊集合点","generated_at":"2062-09-17T06:10:00+08:00"},{"alarm_id":"B-204","model_version":"FLOW-04","recommended_action":"先原地等待20分钟并复核闸门潮位","generated_at":"2062-09-17T06:12:00+08:00"},{"alarm_id":"C-OLD","model_version":"LEGACY-07","recommended_action":"现场复核北向水尺后再选择路线","generated_at":"2042-09-17T06:10:00+08:00","signature_status":"missing"}]}, "end_state": {"alerts":3,"source_versions":"尚未核明","legacy_timestamp":"2042-09-17","public_order":"尚未发布"}, "must_events": [{"event_ref":"ch01-three-alerts","label":"三条分区警报给出互相冲突的行动建议","aliases":["三条警报","互相矛盾的警报"]},{"event_ref":"ch01-old-timestamp","label":"林遥发现旧警报时间戳早于潮镜投运二十年","aliases":["2042年9月17日","早于投运二十年"]}], "forbidden_reveals":["不得揭示2042年警报由人工七灯联络链发出","不得确认林知远当年身份"], "allowed_reveals":["潮镜投运日期为2062年9月17日", "三条警报的分区建议冲突"], "foreshadow_create":["F01","F02"], "foreshadow_payoff":[], "character_changes":["林遥由技术值班转为主动追查记录来源"], "consequences":["延迟下令会压缩社区撤离时间"], "scene_beats":["外环监测曲线快速抬升", "潮镜连续弹出三条分区指令", "许峤要求合并为一条广播", "林遥逐条查看版本元数据", "她发现第三条指向2042年时间戳"], "pace":"FAST"},
    {"number": 2, "title": "十一分钟", "arc_number": 1, "summary": "林遥比较三条警报的模型版本、输入时点和接收窗，发现系统把不同快照当作同一时刻的结论。", "objective": "建立可检验的技术分歧，不把预警系统写成有意志的黑箱。", "conflict": "合并日志缺失十一分钟，许峤担心继续暂停会错过撤离窗口。", "location": "潮镜调度中心", "time_anchor": "2062-09-17 07:00至08:20", "start_state": {"three_alerts":"未合并","missing_window":"未发现"}, "end_state": {"model_versions":3,"merge_window_minutes":11,"cause":"尚未确认"}, "must_events": [{"event_ref":"ch02-version-difference","label":"林遥确认三条警报来自不同模型版本或输入快照","aliases":["版本号不同","输入快照不同"]},{"event_ref":"ch02-missing-window","label":"合并日志缺少十一分钟接收窗口","aliases":["十一分钟","接收窗缺失"]}], "forbidden_reveals":["不得认定有人故意篡改当前系统","不得公开未经核验的安全路线"], "allowed_reveals":["三条警报的模型版本与观测时点不一致"], "foreshadow_create":["F03"], "foreshadow_payoff":[], "character_changes":["许峤允许林遥继续追查，但要求她给出最迟回报时间"], "consequences":["社区仍未收到正式分区指令"], "scene_beats":["林遥导出三份只读运行摘要", "逐项比对风场、潮位和闸门版本", "发现第三份数据落后十一分钟", "许峤给出八十分钟复核期限"], "pace":"FAST"},
    {"number": 3, "title": "第七盏灯", "arc_number": 1, "summary": "林遥和方岑在旧港务档案馆找到一卷时间码为2042年的纸带，母亲林静听到旧联络节奏后拒绝替它命名。", "objective": "把系统异常连到可核验的物理档案与家庭记忆。", "conflict": "方岑愿意给她看副本，不肯打开没有幸存者许可的姓名夹。", "location": "旧港务档案馆", "time_anchor": "2062-09-17 08:30至10:00", "start_state": {"old_record":"仅见索引","identity":"未知"}, "end_state": {"physical_record":"找到纸带副本","timestamp":"2042-09-17","name_register":"仍封存"}, "must_events": [{"event_ref":"ch03-physical-archive","label":"林遥核对纸带原始时间码为2042年9月17日","aliases":["纸带时间码","原始时间码"]},{"event_ref":"ch03-mother-reaction","label":"林静听到七短一长的节奏后承认自己认识该信号","aliases":["七短一长","认识这个节奏"]}], "forbidden_reveals":["不得揭示信号完整含义","不得公开名单姓名"], "allowed_reveals":["档案实体早于潮镜二十年","林静曾接触过相关旧信号"], "foreshadow_create":["F04","F05"], "foreshadow_payoff":["F02"], "character_changes":["林遥第一次把技术调查带到母亲面前"], "consequences":["档案馆只允许带走核验副本"], "scene_beats":["方岑用纸带孔距确认格式", "林遥核对物理时间码与迁移时间", "林静听见节奏后打断对话", "方岑拒绝开放姓名夹", "林遥带走无姓名副本"], "pace":"MEDIUM"},
    {"number": 4, "title": "档案上的风", "arc_number": 1, "summary": "林遥沿旧港务维修图找到七灯联络链：它是人工潮标和无线电组成的应急网，不是预知未来的旧式人工智能。", "objective": "给时间悖论一个技术上可验证的解释，同时保留是谁发出警报的悬念。", "conflict": "她的发现可以解释旧记录来源，却不能证明2026? 事故中谁下过命令。", "location": "旧港务档案馆、北脊旧信号塔", "time_anchor": "2062-09-17 10:00至11:30", "start_state": {"old_signal":"含义未知","beacon_map":"缺页"}, "end_state": {"legacy_network":"七座人工潮标加无线电","warning_source":"人工而非潮镜","sender":"未确认"}, "must_events": [{"event_ref":"ch04-seven-light-chain","label":"林遥确认七灯联络链由七座实体潮标和无线电组成","aliases":["七座潮标","七灯联络链"]},{"event_ref":"ch04-not-prediction","label":"方岑说明旧记录不是人工智能预测，而是现场人工信号","aliases":["人工信号","不是算法预测"]}], "forbidden_reveals":["不得确认林知远是发报人","不得揭示市级事故报告改写者"], "allowed_reveals":["旧系统物理存在","时间戳来自旧纸带记录"], "foreshadow_create":["F09"], "foreshadow_payoff":["F04"], "character_changes":["林遥接受旧技术记录可能比系统元数据更接近原始事件"], "consequences":["七号潮标被列为优先现场检查点"], "scene_beats":["维修图显示七处潮标编号", "方岑演示七短一长的纸带节拍", "林遥确认其为人工无线电联络格式", "黄铜卡扣在她手中与图纸编号相符"], "pace":"MEDIUM"},
    {"number": 5, "title": "不肯签字的人", "arc_number": 2, "summary": "许峤承认自己签过一份热修复：它在模型无法一致时优先给出简短指令，减少过往误报，却隐藏了模型分歧。", "objective": "让当前矛盾有当代制度原因，并让许峤承担真实责任而非成为反派。", "conflict": "许峤担心公开热修复会让居民不再相信任何警报，林遥指出隐藏分歧也在制造风险。", "location": "潮镜调度中心", "time_anchor": "2062-09-17 11:30至12:30", "start_state": {"hotfix":"未公开","current_alerts":"分歧被压平"}, "end_state": {"hotfix":"确认存在","signature":"许峤签署","effect":"只隐藏分歧摘要，不修改原始测量"}, "must_events": [{"event_ref":"ch05-hotfix-admission","label":"许峤承认自己签署过隐藏模型分歧的热修复","aliases":["热修复签字","隐藏分歧"]},{"event_ref":"ch05-trace-preserved","label":"林遥保存热修复版本号与签署时间","aliases":["版本号和签署时间","保存审计信息"]}], "forbidden_reveals":["不得揭示母亲删名的缘由","不得把许峤写成蓄意伤害居民"], "allowed_reveals":["当代系统有分歧展示热修复","许峤承担签字责任"], "foreshadow_create":["F06"], "foreshadow_payoff":[], "character_changes":["许峤从命令林遥接受结论转为允许公布运行版本差异"], "consequences":["林遥必须在风暴前提出另一套通知方式"], "scene_beats":["许峤关掉公共屏幕后承认签字", "他解释热修复的历史误报背景", "林遥展示三份不同快照", "两人约定保留原始数据", "社区要求尽快给出行动指令"], "pace":"MEDIUM"},
    {"number": 6, "title": "锈蚀的潮尺", "arc_number": 2, "summary": "段祺潜入七号潮标维修舱，发现旧机械尺与新传感器回报相差十一分钟，且一次水下巡检被他延后。", "objective": "用现场物证确认当前数据源存在迟滞，并让配角有具体责任。", "conflict": "段祺想独自完成检查，肩伤和风浪让林遥必须决定是否继续依赖不完整读数。", "location": "七号潮标维修舱", "time_anchor": "2062-09-17 12:30至14:30", "start_state": {"gauge":"回报滞后原因未知","maintenance":"缺少一条巡检回执"}, "end_state": {"delay_minutes":11,"cause":"接口盐蚀与旧时钟偏移叠加","route":"北脊坡道需现场复核"}, "must_events": [{"event_ref":"ch06-delay-confirmed","label":"段祺确认七号潮标回报滞后十一分钟","aliases":["潮标滞后十一分钟","十一分钟回报延迟"]},{"event_ref":"ch06-maintenance-omission","label":"段祺承认自己因肩伤延后了一次水下巡检","aliases":["延后巡检","未按时巡检"]}], "forbidden_reveals":["不得把盐蚀说成蓄意破坏","不得确认北脊坡道已安全"], "allowed_reveals":["潮标存在物理延迟","维护记录存在责任缺口"], "foreshadow_create":["F07","F08"], "foreshadow_payoff":[], "character_changes":["段祺接受把风险和未完成巡检写进共享日志"], "consequences":["外环撤离路线必须保留人工观察员"], "scene_beats":["段祺读取机械尺与新传感器", "两组数据差出十一分钟", "盐蚀接口产生间歇丢包", "林遥要求记录未签收的巡检", "段祺承认自己推迟检查"], "pace":"FAST"},
    {"number": 7, "title": "热修复", "arc_number": 2, "summary": "林遥将潮标迟滞、模型版本和热修复时间线合并，确认三条警报来自不同快照；系统把冲突折叠成了一个看似明确的命令。", "objective": "解决当前技术谜团并明确系统、数据和人为决策各自的责任。", "conflict": "公开分歧可能造成短暂混乱，继续隐藏则让社区无法选择合适路线。", "location": "潮镜调度中心", "time_anchor": "2062-09-17 14:30至16:00", "start_state": {"model_versions":3,"clock_delay":11,"hotfix": "已承认但未公开"}, "end_state": {"root_cause":"跨版本快照被热修复压成单一摘要","route_decision":"仍待现场验证"}, "must_events": [{"event_ref":"ch07-root-cause","label":"林遥证明三条警报来自不同时间快照，聚合热修复隐藏了分歧","aliases":["不同快照","隐藏模型分歧"]},{"event_ref":"ch07-public-dissent","label":"许峤同意把模型分歧和各自适用时点公开给调度组","aliases":["公开版本差异","显示不确定性"]}], "forbidden_reveals":["不得确认完整的灰汐夜事故责任链","不得把概率预报说成确定结果"], "allowed_reveals":["当前矛盾由版本与时钟不同步导致","许峤公开自己的热修复签字"], "foreshadow_create":[], "foreshadow_payoff":["F01","F03","F06"], "character_changes":["许峤接受展示不确定性","林遥开始提出分区而非单一总命令"], "consequences":["调度组需要一个人工复核后的分区方案"], "scene_beats":["林遥按时间重排三份快照", "发现潮标迟滞进入不同模型输入", "热修复将冲突压成单条摘要", "许峤签署公开差异说明", "乔雯要求每条路线标注撤回条件"], "pace":"FAST"},
    {"number": 8, "title": "没有名字的名单", "arc_number": 2, "summary": "林静终于解释2042年档案目录上的空白：九名幸存者请求隐去身份，她删掉了姓名索引，却没有删掉原始信号。", "objective": "揭示母亲的保护行为及其对女儿造成的信任代价。", "conflict": "林遥需要区分保护隐私的删名与改写事故结论的官方删除。", "location": "林静家、旧港务档案馆", "time_anchor": "2062-09-17 16:00至17:00", "start_state": {"blank_register":"原因未知","mother_testimony":"未确认"}, "end_state": {"redaction":"九名幸存者应请求删名","signal_content":"保留","official_report":"仍需原件核验"}, "must_events": [{"event_ref":"ch08-redaction-explained","label":"林静承认自己按九名幸存者的请求删去姓名索引","aliases":["九名幸存者","删去姓名索引"]},{"event_ref":"ch08-signal-intact","label":"方岑确认纸带信号内容仍在，删节的是身份目录","aliases":["信号内容仍在","只删姓名"]}], "forbidden_reveals":["不得提前确认林知远如何死亡","不得公开九名幸存者身份"], "allowed_reveals":["母亲参与2042年值班","删名为保护幸存者隐私"], "foreshadow_create":["F10"], "foreshadow_payoff":["F05"], "character_changes":["林遥接受母亲有保护动机，也明确指出沉默造成的伤害"], "consequences":["方岑同意为脱敏原件制作独立校验副本"], "scene_beats":["林静拒绝先谈姓名", "她说明幸存者担心被追责", "林遥区分身份删节和信号内容", "方岑展示未剪切的纸带", "母女决定继续核验父亲那一段"], "pace":"SLOW"},
    {"number": 9, "title": "北向信号", "arc_number": 3, "summary": "完整纸带与维修记录证明林遥的父亲林知远在灰汐夜值守七号线，发出北向信号并在救援中遇难；市级报告后来把延误闸门的责任改写成自然潮位突变。", "objective": "揭示家庭秘密和公共责任，同时让证据由多个独立来源交叉证明。", "conflict": "林遥想公开父亲的名字，母亲要求先取得其他幸存者同意并保护仍在世者。", "location": "旧港务档案馆", "time_anchor": "2062-09-17 17:00至18:30", "start_state": {"father_identity":"推定失踪","official_report":"旧副本未核"}, "end_state": {"father":"七号线值守并参与救援，后遇难","report":"官方事故归因存在改写","public_names":"仍需同意"}, "must_events": [{"event_ref":"ch09-father-signal","label":"林遥通过纸带和交接簿确认林知远发出七号线北向信号","aliases":["林知远","北向信号"]},{"event_ref":"ch09-report-rewrite","label":"方岑指出事故报告把延误闸门改写为无法预见的潮位突变","aliases":["延误闸门","事故报告改写"]}], "forbidden_reveals":["不得断言所有市政人员都参与改写","不得未经同意公开其他幸存者姓名"], "allowed_reveals":["父亲在救援中遇难","存在对事故责任的官方改写"], "foreshadow_create":[], "foreshadow_payoff":["F09"], "character_changes":["林遥从寻找家族清白转向要求可追责的事实链"], "consequences":["需要将旧信号与当前北脊地形重新测绘"], "scene_beats":["黄铜卡扣与值班簿编号吻合", "原始纸带出现父亲呼号", "救援交接记录证明他未返岗", "事故报告版本之间的闸门时点被改动", "母女决定把姓名授权与事实证明分开处理"], "pace":"SLOW"},
    {"number": 10, "title": "低潮窗", "arc_number": 3, "summary": "林遥、段祺和乔雯用现场潮尺复核北脊坡道，发现它在低潮窗内可以分批通行，但外环闸门仍需要人工观察与撤回条件。", "objective": "把历史信号转换成当前可检验的路线，不把旧经验当成现成答案。", "conflict": "风势加大，段祺肩伤限制潜水时间；乔雯必须在信息不完整时决定通知节奏。", "location": "七号潮标、北脊坡道", "time_anchor": "2062-09-17 18:30至20:00", "start_state": {"north_route":"未验证","outer_gate":"运行中"}, "end_state": {"north_route":"低潮窗口分批通行，设人工观察员","withdrawal_condition":"潮位超过标线即撤回"}, "must_events": [{"event_ref":"ch10-route-verified","label":"林遥和段祺现场测出北脊坡道的可通行低潮窗口","aliases":["低潮窗口","北脊坡道测量"]},{"event_ref":"ch10-abort-rule","label":"乔雯为北脊路线发布明确的潮位撤回条件","aliases":["撤回条件","超过标线撤回"]}], "forbidden_reveals":["不得把北脊路线宣称为无风险","不得隐去段祺延迟巡检的责任"], "allowed_reveals":["坡道可在有限时间内分批通行","需要现场观察员和撤回阈值"], "foreshadow_create":[], "foreshadow_payoff":["F07","F08"], "character_changes":["段祺让乔雯实时记录设备不确定性","乔雯接受发出带条件的行动指令"], "consequences":["社区开始分批集合，无法到达坡道者转入内环避难点"], "scene_beats":["段祺读取机械潮尺", "林遥用第二个传感器复核", "两人测出低潮时间窗", "乔雯安排单向分批与听障居民引导", "撤回阈值在无线电中复诵"], "pace":"FAST"},
    {"number": 11, "title": "灯塔线", "arc_number": 3, "summary": "强风压过外环，旧七灯信号被重新用于人工中继。林遥必须在保住潮汐能闸与维持北脊撤离之间选择，许峤承担公开指挥责任。", "objective": "让技术事实、人际责任和行动后果在风暴峰值相交。", "conflict": "外环闸门继续供能会让北脊低点积水上升；打开泄压通道会损失潮汐能设备并暂时切断一个社区的电力。", "location": "北脊旧信号塔、潮镜调度中心", "time_anchor": "2062-09-17 20:00至23:30", "start_state": {"storm":"进入外环","evacuation":"分批执行","seven_beacon":"人工复核中"}, "end_state": {"north_route":"完成主要分批撤离","energy_gate":"为降低水位而临时泄压","communications":"保留人工中继"}, "must_events": [{"event_ref":"ch11-manual-relay","label":"方岑和乔雯按七灯节奏建立人工中继","aliases":["七灯节奏","人工中继"]},{"event_ref":"ch11-costly-choice","label":"许峤签署临时泄压指令并承担设备损失","aliases":["泄压指令","承担设备损失"]}], "forbidden_reveals":["不得让潮镜给出全知式精确预测","不得让所有居民无代价地安全撤离"], "allowed_reveals":["人可以在模型分歧中做有条件的决策","泄压会造成真实基础设施损失"], "foreshadow_create":[], "foreshadow_payoff":[], "character_changes":["许峤公开承担指挥选择","林遥不再追求一个没有误差的答案"], "consequences":["外环一段潮汐能设备受损，社区短时停电但主要撤离完成"], "scene_beats":["风浪切断一段自动中继", "方岑用旧节奏确认灯塔信号", "乔雯按批次回报居民抵达", "林遥向许峤说明闸门与撤离的冲突", "许峤签发泄压并记录不确定性", "北脊坡道按撤回阈值关闭"], "pace":"VERY_FAST"},
    {"number": 12, "title": "回潮以后", "arc_number": 3, "summary": "风暴退去后，栖潮城公布经脱敏的原始证据和版本审计，保留幸存者身份选择权，并启动潮镜与事故档案双重独立复核。", "objective": "完成当卷悬念，给出事实公开、隐私和系统治理的可执行结局。", "conflict": "公众要求完整名单，幸存者只同意公开经核验的时间线；林遥必须提出不靠家族叙述的证据方案。", "location": "旧港务档案馆、潮镜调度中心", "time_anchor": "2062-09-18 06:00至中午", "start_state": {"storm":"已过峰值","damage":"外环局部停电","archive":"仍有删节争议"}, "end_state": {"public_record":"发布脱敏时间线与模型版本","private_archive":"原件独立托管","review":"启动外部审计","family":"母女开始以事实重建信任"}, "must_events": [{"event_ref":"ch12-redacted-audit","label":"林遥公布脱敏证据、版本差异和未能确认的事项","aliases":["脱敏证据","未能确认的事项"]},{"event_ref":"ch12-independent-audit","label":"许峤同意由独立团队审计潮镜热修复与灰汐夜档案","aliases":["独立审计","外部复核"]}], "forbidden_reveals":["不得声称所有历史责任都已解决","不得公布未授权的幸存者姓名"], "allowed_reveals":["公开可核对的时间线、签署与原始信号","保留未授权身份的隐私"], "foreshadow_create":[], "foreshadow_payoff":["F10"], "character_changes":["林遥从证明个人记忆转为维护可复核公共记录","林静承认沉默造成的信任损失"], "consequences":["风暴造成设备损失和局部断电，系统与档案审计进入后续阶段"], "scene_beats":["乔雯汇总分区回执和未联系到的居民", "段祺记录损坏闸门并接受复检", "方岑制作原件校验清单", "林遥发布脱敏时间线与不确定事项", "许峤签署独立审计通知", "母女约定下一次谈话从原始记录开始"], "pace":"SLOW"},
]


class Api:
    def __init__(self, base: str):
        self.base = base

    def request(self, method: str, path: str, value: dict[str, Any] | None = None) -> Any:
        body = json.dumps(value, ensure_ascii=False).encode("utf-8") if value is not None else None
        request = Request(
            self.base + path,
            data=body,
            method=method,
            headers={"Content-Type": "application/json"} if body is not None else {},
        )
        try:
            with urlopen(request, timeout=15) as response:
                raw = response.read()
                return json.loads(raw.decode("utf-8")) if raw else None
        except HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:2000]
            raise RuntimeError(f"LOCAL_API_{method}_{path}_{exc.code}:{detail}") from exc
        except URLError as exc:
            raise RuntimeError(f"LOCAL_API_UNREACHABLE:{type(exc.reason).__name__}") from exc


def _sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _chapter_plan(
    chapter: dict[str, Any],
    character_ids: dict[str, str],
    thread_ids: dict[str, str],
    canon_ids: dict[str, str],
) -> dict[str, Any]:
    cast_keys = ["lin_yao", "lin_jing", "fang_cen", "xu_qiao", "duan_qi", "qiao_wen"]
    if chapter["number"] <= 4:
        cast_keys = ["lin_yao", "fang_cen", "xu_qiao", "qiao_wen"]
    elif chapter["number"] <= 8:
        cast_keys = ["lin_yao", "lin_jing", "fang_cen", "xu_qiao", "duan_qi"]
    foreshadow_lookup = {item["id"]: item for item in FORESHADOWS}
    allowed_fact_by_chapter = {
        1: [], 2: [], 3: [], 4: ["old_chain"], 5: [], 6: [],
        7: ["current_root_cause"], 8: ["lin_jing_redaction"],
        9: ["lin_zhiyuan", "official_revision"], 10: [], 11: [], 12: [],
    }
    foreshadow_create = [
        {
            "foreshadow_ref": ref,
            "label": foreshadow_lookup[ref]["plant"],
            "aliases": [foreshadow_lookup[ref]["plant"]],
        }
        for ref in chapter.get("foreshadow_create", [])
    ]
    foreshadow_payoff = [
        {
            "foreshadow_ref": ref,
            "label": foreshadow_lookup[ref]["payoff"],
            "aliases": [foreshadow_lookup[ref]["payoff"]],
        }
        for ref in chapter.get("foreshadow_payoff", [])
    ]
    return {
        **chapter,
        "volume_number": 1,
        "pov_mode": "THIRD_PERSON_LIMITED",
        "pov_character_ref": character_ids["lin_yao"],
        "cast_refs": [character_ids[key] for key in cast_keys],
        "allowed_reveals": [canon_ids[key] for key in allowed_fact_by_chapter[chapter["number"]]],
        "foreshadow_create": foreshadow_create,
        "foreshadow_payoff": foreshadow_payoff,
        "target_words": 3200,
        "locked": True,
    }


def _only_empty_branch_shells(chapters: list[dict[str, Any]]) -> bool:
    for chapter in chapters:
        if (
            chapter.get("active") is not True
            or str(chapter.get("status") or "").upper() != "DRAFT"
            or str(chapter.get("content") or "").strip()
            or int(chapter.get("word_count") or 0) != 0
            or chapter.get("current_writer_draft_id")
            or chapter.get("quality_status")
            or chapter.get("quality_approved_at")
            or chapter.get("written_at")
            or chapter.get("source_scene_ids")
            or not (chapter.get("world_branch_id") or chapter.get("pending_world_branch_id"))
        ):
            return False
    return True


def _merge_tidal_echo_entity_context(
    existing_profile: dict[str, Any],
    entity: dict[str, Any],
) -> dict[str, Any]:
    profile = dict(existing_profile or {})
    expected_values = {"tidal_echo_key": entity["key"]}
    if "initial_public_alarm_records" in entity["profile"]:
        expected_values["initial_public_alarm_records"] = entity["profile"]["initial_public_alarm_records"]
    for key, value in expected_values.items():
        existing = profile.get(key)
        if existing is not None and existing != value:
            raise RuntimeError(f"TIDAL_ECHO_ENTITY_CONTEXT_CONFLICT:{entity['key']}:{key}")
        profile[key] = value
    return profile


def build_foundation() -> dict[str, Any]:
    if os.environ.get("AI_MAX_OUTPUT_TOKENS"):
        raise RuntimeError("TIDAL_ECHO_UNEXPECTED_FIXED_OUTPUT_CAP")
    summary_path = WORKSPACE / "workspace-summary.json"
    summary = json.loads(summary_path.read_text(encoding="utf-8"))
    project_id = summary["project_id"]
    api = Api(API_BASE)
    project = api.request("GET", f"/projects/{project_id}")
    if project.get("story_seed") not in (None, "", STORY_SEED):
        raise RuntimeError("TIDAL_ECHO_PROJECT_HAS_DIFFERENT_STORY_SEED")
    existing_chapters = api.request("GET", f"/projects/{project_id}/chapters")
    existing_scenes = api.request("GET", f"/projects/{project_id}/scenes")
    existing_runs = api.request("GET", f"/projects/{project_id}/auto-director/runs?limit=50")
    if (
        existing_scenes
        or not _only_empty_branch_shells(existing_chapters)
        or any(str(item.get("status") or "").upper() in {"RUNNING", "PAUSED"} for item in existing_runs)
    ):
        raise RuntimeError("TIDAL_ECHO_MANUSCRIPT_ALREADY_EXISTS")

    api.request("PATCH", f"/projects/{project_id}", {
        "story_seed": STORY_SEED,
        "target_chapter_words": 3200,
        "min_chapter_words": 2700,
        "max_chapter_words": 3600,
        "status": "ACTIVE",
        "autonomy_settings": {
            "quality_gate": {"require_critic": True},
            "tidal_echo": {"revision": FOUNDATION_VERSION, "pov_policy": "sole third-person limited through 林遥"},
        },
    })

    existing_entities = api.request("GET", f"/projects/{project_id}/world-entities")
    entity_ids: dict[str, str] = {}
    for item in WORLD_ENTITIES:
        result = next((row for row in existing_entities if row.get("name") == item["name"]), None)
        if result is None:
            profile = {**item["profile"], "tidal_echo_key": item["key"]}
            result = api.request("POST", f"/projects/{project_id}/world-entities", {
                "entity_type": item["entity_type"],
                "name": item["name"],
                "profile": profile,
                "active": True,
            })
            existing_entities.append(result)
        else:
            profile = _merge_tidal_echo_entity_context(result.get("profile") or {}, item)
            if profile != (result.get("profile") or {}):
                result = api.request("PATCH", f"/world-entities/{result['id']}", {"profile": profile})
                for index, current in enumerate(existing_entities):
                    if current.get("id") == result["id"]:
                        existing_entities[index] = result
                        break
        entity_ids[item["key"]] = result["id"]

    existing_characters = api.request("GET", f"/projects/{project_id}/characters")
    character_ids: dict[str, str] = {}
    for item in CHARACTERS:
        result = next((row for row in existing_characters if row.get("name") == item["name"]), None)
        if result is None:
            profile = {**item["profile"], "age_2062": item["age"]}
            result = api.request("POST", f"/projects/{project_id}/characters", {
                "name": item["name"],
                "profile": profile,
                "personality": item["personality"],
                "core_values": item["core_values"],
                "boundaries": item["boundaries"],
                "goals": item["goals"],
                "current_state": item["current_state"],
                "physical_state": item["physical_state"],
                "emotional_state": item["emotional_state"],
                "abilities": item["abilities"],
                "voice_profile": item["voice_profile"],
                "relationships": item["relationships"],
                "secrets": item["secrets"],
                "narrative_relevance": item["narrative_relevance"],
                "agent_enabled": True,
                "agent_profile": {"role": item["role"], "knowledge_boundary": profile["knowledge_boundary"]},
                "active": True,
            })
        character_ids[item["key"]] = result["id"]

    existing_threads = api.request("GET", f"/projects/{project_id}/story-threads")
    thread_ids: dict[str, str] = {}
    for item in THREADS:
        result = next((row for row in existing_threads if row.get("title") == item["title"]), None)
        if result is None:
            result = api.request("POST", f"/projects/{project_id}/story-threads", {key: value for key, value in item.items() if key != "key"})
        thread_ids[item["key"]] = result["id"]

    canon_ids: dict[str, str] = {}
    canon_facts = [
        {"key": "timeline", "fact_type": "CORE_CANON", "proposition": "故事现在为2062年9月17日至18日；潮镜投运日为2062年9月17日。灰汐夜发生于2042年9月17日，两日期相差整二十年。", "data": {"immutable_timeline": True}},
        {"key": "system_limits", "fact_type": "CORE_CANON", "proposition": "潮镜只处理传感器和模型给出的概率与分区建议，不拥有意识，不会知道未接入的信息，也不能保证单一正确预报。", "data": {"system": "tide_mirror", "rule": "probabilistic_and_versioned"}},
        {"key": "weather_limits", "fact_type": "CORE_CANON", "proposition": "青鳞风暴按栖潮城既有气象序列估计为百年重现概率级别；该概率不是精确周期，也不代表系统知道未来。", "data": {"forecast_is_probability": True}},
        {"key": "alert_a", "fact_type": "WORLD_FACT", "proposition": "2062-09-17 06:10，潮镜显示警报A-611（TIDE-11）：外环应在07:00前分批转移到北脊集合点；签名存在。", "data": {"canon_key": "TIDAL_ECHO_ALERT_A_611", "location_key": "control_center", "alarm_id": "A-611", "model_version": "TIDE-11", "generated_at": "2062-09-17T06:10:00+08:00", "district": "外环", "recommended_action": "在07:00前分批转移到北脊集合点", "signature_status": "present"}},
        {"key": "alert_b", "fact_type": "WORLD_FACT", "proposition": "2062-09-17 06:12，潮镜显示警报B-204（FLOW-04）：外环与南环交界应原地等待20分钟并复核闸门潮位；该快照截止时间为05:50。", "data": {"canon_key": "TIDAL_ECHO_ALERT_B_204", "location_key": "control_center", "alarm_id": "B-204", "model_version": "FLOW-04", "generated_at": "2062-09-17T06:12:00+08:00", "observation_cutoff": "2062-09-17T05:50:00+08:00", "district": "外环与南环交界", "recommended_action": "原地等待20分钟并复核闸门潮位", "signature_status": "present"}},
        {"key": "alert_c", "fact_type": "WORLD_FACT", "proposition": "2062-09-17 06:13，潮镜在当前警报队列显示警报C-OLD（LEGACY-07），生成时间字段为2042-09-17 06:10；签名缺失，记录来源尚未确认。", "data": {"canon_key": "TIDAL_ECHO_ALERT_C_OLD", "location_key": "control_center", "alarm_id": "C-OLD", "model_version": "LEGACY-07", "generated_at": "2042-09-17T06:10:00+08:00", "observation_cutoff": None, "district": "外环", "recommended_action": "现场复核北向水尺后再选择路线", "signature_status": "missing", "historical_origin": "unknown"}},
        {"key": "old_chain", "fact_type": "SECRET_CANON", "proposition": "2042年灰汐夜，七灯联络链使用人工潮标与港务无线电发出过北向信号；这不是潮镜或任何人工智能预测。", "data": {"canon_key": "TIDAL_ECHO_2042_MANUAL_SIGNAL", "planned_reveal_chapter": 4}},
        {"key": "lin_zhiyuan", "fact_type": "SECRET_CANON", "proposition": "林知远在2042年灰汐夜值守七号线，发出北向信号，并在后续救援中遇难；女儿林遥开篇只知道他失踪并被推定遇难。", "data": {"canon_key": "TIDAL_ECHO_LIN_ZHIYUAN", "planned_reveal_chapter": 9}},
        {"key": "lin_jing_redaction", "fact_type": "SECRET_CANON", "proposition": "林静按九名幸存者请求删除了姓名索引，但保留了纸带信号内容；她没有改写闸门记录。", "data": {"canon_key": "TIDAL_ECHO_LIN_JING_REDACTION", "planned_reveal_chapter": 8}},
        {"key": "official_revision", "fact_type": "SECRET_CANON", "proposition": "灰汐夜市级事故报告将一段延误闸门的签署时点改写为自然潮位突变，原因涉及避免港务责任追究；没有证据证明所有参与者都知情。", "data": {"canon_key": "TIDAL_ECHO_OFFICIAL_REPORT_REVISION", "planned_reveal_chapter": 9}},
        {"key": "current_root_cause", "fact_type": "SECRET_CANON", "proposition": "2062年三条警报来自三个不同模型/数据快照；潮镜热修复隐藏了分歧摘要，七号潮标另有十一分钟的时钟/回报迟滞。没有单一恶意攻击者。", "data": {"canon_key": "TIDAL_ECHO_2062_CONTRADICTIONS", "planned_reveal_chapter": 7}},
    ]
    existing_canon = api.request("GET", f"/projects/{project_id}/canon")
    by_canon_key = {row.get("data", {}).get("canon_key"): row for row in existing_canon if row.get("data", {}).get("canon_key")}
    for item in canon_facts:
        stable_key = item["data"].get("canon_key", f"TIDAL_ECHO_{item['key'].upper()}")
        data = dict(item["data"])
        location_key = data.pop("location_key", None)
        if location_key:
            data["location_id"] = entity_ids[location_key]
        result = by_canon_key.get(stable_key) or next(
            (row for row in existing_canon if row.get("proposition") == item["proposition"]),
            None,
        )
        if result is None:
            result = api.request("POST", f"/projects/{project_id}/canon", {
                "fact_type": item["fact_type"],
                "proposition": item["proposition"],
                "data": {**data, "canon_key": stable_key},
                "locked": True,
            })
            by_canon_key[stable_key] = result
        canon_ids[item["key"]] = result["id"]

    reveal_conditions = {
        "old_chain": "第4章：正文由纸带、潮标和无线电格式给出相互印证的证据。",
        "lin_zhiyuan": "第9章：至少由原始呼号、值班簿和救援交接三项来源交叉核实。",
        "lin_jing_redaction": "第8章：正文呈现林静证词及保留的信号原件，匿名者姓名不得外泄。",
        "official_revision": "第9章：正文对照两个有来源标记的报告版本，说明证据边界。",
        "current_root_cause": "第7章：正文比较三份快照、版本字段和七号潮标时钟差。",
    }
    reveal_characters = {
        "old_chain": ["lin_yao", "lin_jing", "fang_cen"],
        "lin_zhiyuan": ["lin_yao", "lin_jing", "fang_cen"],
        "lin_jing_redaction": ["lin_jing"],
        "official_revision": ["lin_yao", "lin_jing", "fang_cen"],
        "current_root_cause": ["lin_yao", "xu_qiao"],
    }
    existing_reveals = api.request("GET", f"/projects/{project_id}/reveal-constraints")
    existing_reveal_by_fact = {item.get("canon_fact_id"): item for item in existing_reveals}
    for key, minimum_condition in reveal_conditions.items():
        allowed_ids = [character_ids[name] for name in reveal_characters[key]]
        existing_reveal = existing_reveal_by_fact.get(canon_ids[key])
        if existing_reveal is None:
            api.request("POST", f"/projects/{project_id}/reveal-constraints", {
                "canon_fact_id": canon_ids[key],
                "status": "LOCKED",
                "minimum_condition": minimum_condition,
                "allowed_character_ids": allowed_ids,
                "notes": "实战设定约束。未达到最低正文证据条件前，角色认知和正文不得把该事实当作已知。",
            })

    os.environ["DATABASE_URL"] = "sqlite:///" + (WORKSPACE / "tidal-echo.sqlite").as_posix()
    os.environ["AI_PROVIDER"] = "disabled"
    os.environ["AI_API_KEY"] = ""
    os.environ["AI_EMBEDDING_PROVIDER"] = "disabled"
    os.environ["AI_EMBEDDING_API_KEY"] = ""
    os.environ.pop("AI_CREDENTIAL_MASTER_KEY", None)
    from app.db import SessionLocal
    from app.models import RevealConstraint
    from sqlalchemy import select
    with SessionLocal() as db:
        for key, names in reveal_characters.items():
            constraint = db.scalar(select(RevealConstraint).where(
                RevealConstraint.project_id == project_id,
                RevealConstraint.canon_fact_id == canon_ids[key],
            ))
            if constraint:
                constraint.status = "LOCKED"
                constraint.minimum_condition = reveal_conditions[key]
                constraint.allowed_character_ids = [character_ids[name] for name in names]
        db.commit()

    existing_arcs = api.request("GET", f"/projects/{project_id}/story-arcs")
    for number, item in enumerate((
        {"title": "异常警报与旧记录", "core_question": "谁在潮镜投运之前发出了这条警报？", "core_conflict": "多版本预测分歧与有限撤离窗口", "status": "ACTIVE", "progress": 0.0, "source_scene_ids": []},
        {"title": "灰汐夜与删名档案", "core_question": "保护幸存者隐私如何与公开事故责任兼容？", "core_conflict": "家庭记忆、档案证据和机构责任互相牵制", "status": "ACTIVE", "progress": 0.0, "source_scene_ids": []},
        {"title": "北脊路线与风暴决策", "core_question": "如何在模型不一致时为居民提供可撤回的行动建议？", "core_conflict": "有限现场观测、闸门损失和疏散时间", "status": "ACTIVE", "progress": 0.0, "source_scene_ids": []},
    ), 1):
        if not any(row.get("title") == item["title"] for row in existing_arcs):
            created = api.request("POST", f"/projects/{project_id}/story-arcs", item)
            existing_arcs.append(created)

    writing_rules = {
        "protocol": "tidal-echo-writing-bible-v1",
        "genre": "原创科幻悬疑",
        "pov": "第三人称限知，唯一视角角色林遥。不得切入其他人物的内心。",
        "tense": "中文小说自然叙述；每场景的感知、推断和未知边界跟随林遥。",
        "style": ["克制、具体、面向可观察细节", "让情绪从行动、选择和对话呈现", "术语第一次出现时用场景语境让读者理解"],
        "world_rules": ["系统只产生带版本和观测时点的概率判断", "现场机械潮标会受盐蚀、时钟和通信延迟影响", "七灯链是人工信号网络，不是旧版人工智能", "每条撤离方案须标注适用片区、观察员、撤回条件"],
        "pov_rules": ["林遥没看到或没听到的私下信息不能写成事实", "允许林遥作出标注为推测的合理推断", "未揭示的秘密须通过正式场景证据进入认知"],
        "dialogue_rules": {item["name"]: item["voice_profile"] for item in CHARACTERS},
        "privacy_rules": ["幸存者姓名仅在其同意后公开", "不得让任何单个角色凭直觉知道档案密级内容"],
    }
    if not api.request("GET", f"/projects/{project_id}/writing-bibles"):
        api.request("POST", f"/projects/{project_id}/writing-bibles", {"version": 1, "active": True, "rules": writing_rules})
    if not api.request("GET", f"/projects/{project_id}/anti-ai-bibles"):
        api.request("POST", f"/projects/{project_id}/anti-ai-bibles", {
            "version": 1,
            "active": True,
            "disabled_expressions": [],
            "warning_expressions": [],
            "frequency_limits": {},
            "writing_principles": ["避免用整段抽象概括代替场景", "避免所有角色使用同一种句式", "避免把模型评分写成读者评价"],
            "future_risk_labels": ["重复解释", "无来源的预言式知识", "无代价的技术解决"],
        })

    plan_arcs = [
        {"volume_number": 1, "number": 1, "title": "异常与调查", "goal": "定位三条警报的来源并发现2042年旧记录", "summary": "从警报冲突推进到七灯人工信号的物理来源", "turning_points": ["第三条警报时间早于潮镜投运", "确认不同快照被同时展示", "发现纸带时间码"], "thread_refs": [thread_ids["warning"], thread_ids["gray_tide"]], "core_question": "旧警报是谁发出的？", "start_state": {"warning_sources": "unknown"}, "end_state": {"legacy_signal": "manual_network_confirmed"}},
        {"volume_number": 1, "number": 2, "title": "秘密与代价", "goal": "把历史档案、家庭删名与当前传感器迟滞连接起来", "summary": "三条警报的技术原因被确认，但公开事实将伤及仍在世的幸存者", "turning_points": ["许峤承认热修复", "段祺确认十一分钟迟滞", "林静解释删名"], "thread_refs": [thread_ids["warning"], thread_ids["gray_tide"], thread_ids["north_ridge"]], "core_question": "保护隐私是否必须牺牲公共责任？", "start_state": {"root_cause": "partial"}, "end_state": {"historical_signal": "verified_sources_pending"}},
        {"volume_number": 1, "number": 3, "title": "真相与选择", "goal": "在风暴峰值前验证路线、执行分区行动并发布可审计记录", "summary": "主要撤离完成且基础设施付出代价，城内启动独立审计", "turning_points": ["父亲身份交叉核实", "北脊低潮窗实测", "许峤签发泄压命令", "脱敏审计公布"], "thread_refs": [thread_ids["warning"], thread_ids["gray_tide"], thread_ids["north_ridge"]], "core_question": "如何公开事实又不再次伤害幸存者？", "start_state": {"evacuation": "conditional"}, "end_state": {"audit": "independent_review_open"}},
    ]

    plan_chapters = [_chapter_plan(chapter, character_ids, thread_ids, canon_ids) for chapter in CHAPTERS]
    plan_payload = {
        "framing": {
            "inspiration": STORY_SEED,
            "genre": "科幻悬疑",
            "audience": "成人读者",
            "target_chapters": 12,
            "target_words_per_chapter": 3200,
            "pov": "THIRD_PERSON_LIMITED",
            "ending_known": True,
            "tone": "克制、具体、紧迫但不夸张；以林遥能观察和核验的内容推进",
            "style_samples": [],
            "forbidden_content": ["不得无故切换到林遥之外的内心视角", "不得把概率描述为精确预言", "不得在正文审核前把未核实事件登记为正式事实"],
        },
        "premise": STORY_SEED,
        "style_guide": {
            "genre": "科幻悬疑",
            "pov": "第三人称限知，唯一视角林遥",
            "tone": "克制、具体、现场感强",
            "audience": "成人读者",
            "forbidden_content": ["无来源的信息", "匿名幸存者身份泄漏", "全知式系统旁白"],
            "target_chinese_characters": "每章约2500至3500中文字，目标3000；不得用重复段落凑长度",
        },
        "anti_ai_rules": {
            "writing_principles": writing_rules["style"],
            "dialogue_rules": writing_rules["dialogue_rules"],
            "pov_rules": writing_rules["pov_rules"],
            "privacy_rules": writing_rules["privacy_rules"],
        },
        "macro_plan": {
            "three_act_structure": {"act_1": [1, 4], "act_2": [5, 8], "act_3": [9, 12]},
            "central_causal_chain": ["多快照分歧被热修复隐藏", "旧档案被误映射为系统警报", "潮标迟滞扭曲当前风险", "现场复核形成有条件路线", "公开版本差异后分区撤离"],
            "ending": "风暴造成设备损失但主要撤离完成；公开脱敏证据并启动独立审计，不宣称历史责任已全部解决。",
            "pov_lock": "林遥第三人称限知，十二章不换主视角。",
        },
        "arcs": plan_arcs,
        "volumes": [{
            "number": 1,
            "title": "七灯风暴",
            "summary": "栖潮城在青鳞风暴前追查互相矛盾的预警，并还原灰汐夜的人工信号与事故档案。",
            "start_chapter": 1,
            "end_chapter": 12,
            "arc_numbers": [1, 2, 3],
            "turning_points": ["旧警报时间戳早二十年", "母亲承认删去九名幸存者索引", "林遥确认父亲发出北向信号", "风暴峰值时许峤签署泄压"],
            "theme": "可复核的公共事实、私人隐私与承担选择",
            "core_question": "当系统给出互相冲突的风险建议，谁来承担选择的责任？",
            "major_conflict": "风暴期限、模型分歧、传感器迟滞与旧事故责任同时压缩决策窗口",
            "start_state": {"city": "潮镜刚投运", "warning": "三条分歧警报", "archive": "灰汐夜目录缺页"},
            "end_state": {"evacuation": "主要撤离完成，设备受损", "records": "脱敏证据公开，原件独立托管", "system": "独立审计启动"},
            "main_thread": thread_ids["warning"],
            "ending_turn": "风暴过去后，原始记录终于公开，但责任调查才刚开始。",
            "foreshadowing": FORESHADOWS,
        }],
        "chapters": plan_chapters,
    }
    plans = api.request("GET", f"/projects/{project_id}/planning/plans")
    matching_plan = next((item for item in plans if (item.get("generation_report") or {}).get("tidal_echo_foundation") == FOUNDATION_VERSION), None)
    if matching_plan:
        plan_id = matching_plan["id"]
        approved = matching_plan if matching_plan["status"] == "APPROVED" else api.request("POST", f"/projects/{project_id}/planning/plans/{plan_id}/approve", {})
    elif any((item.get("generation_report") or {}).get("tidal_echo_foundation") not in {"tidal-echo-foundation-v1", "tidal-echo-foundation-v2", "tidal-echo-foundation-v3", "tidal-echo-foundation-v4", "tidal-echo-foundation-v5", FOUNDATION_VERSION} for item in plans):
        raise RuntimeError("TIDAL_ECHO_DIFFERENT_PLAN_ALREADY_EXISTS")
    else:
        os.environ["DATABASE_URL"] = "sqlite:///" + (WORKSPACE / "tidal-echo.sqlite").as_posix()
        os.environ["AI_PROVIDER"] = "disabled"
        os.environ["AI_API_KEY"] = ""
        os.environ["AI_EMBEDDING_PROVIDER"] = "disabled"
        os.environ["AI_EMBEDDING_API_KEY"] = ""
        os.environ.pop("AI_CREDENTIAL_MASTER_KEY", None)
        from app.db import SessionLocal
        from app.models import Project
        from app.planning import persist_plan, validate_plan_references
        with SessionLocal() as db:
            db_project = db.get(Project, project_id)
            validation_errors = validate_plan_references(db, project_id, plan_payload)
            if validation_errors:
                raise RuntimeError(f"TIDAL_ECHO_PLAN_REFERENCE_INVALID:{validation_errors[0]}")
            plan = persist_plan(
                db,
                db_project,
                plan_payload,
                provider="author-planned-foundation",
                model="none",
                request_id=FOUNDATION_VERSION,
                report={"tidal_echo_foundation": FOUNDATION_VERSION, "model_generated_manuscript_prose": False},
            )
            db.commit()
            plan_id = plan.id
        approved = api.request("POST", f"/projects/{project_id}/planning/plans/{plan_id}/approve", {})
    if approved.get("status") != "APPROVED" or approved.get("counts", {}).get("chapters") != 12:
        raise RuntimeError("TIDAL_ECHO_PLAN_APPROVAL_INVALID")

    setting_doc = _render_setting_document(project_id, character_ids, entity_ids, thread_ids, canon_ids, plan_id)
    (WORKSPACE / "story-bible.md").write_text(setting_doc, encoding="utf-8")
    (WORKSPACE / "chapter-plan.json").write_text(json.dumps(plan_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    audit = _setting_audit(plan_payload)
    (WORKSPACE / "setting-conflict-audit.md").write_text(audit, encoding="utf-8")
    timeline = _timeline_document()
    (WORKSPACE / "timeline.md").write_text(timeline, encoding="utf-8")
    foreshadow_doc = "# 《潮汐回声》伏笔台账\n\n" + "\n".join(
        f"- {item['id']}：第{item['plant_chapter']}章埋设，{item['plant']}；计划于第{item['payoff_chapter']}章回收，{item['payoff']}。"
        for item in FORESHADOWS
    ) + "\n"
    (WORKSPACE / "foreshadowing-register.md").write_text(foreshadow_doc, encoding="utf-8")

    files = ["story-bible.md", "chapter-plan.json", "setting-conflict-audit.md", "timeline.md", "foreshadowing-register.md"]
    manifest = {
        "foundation_version": FOUNDATION_VERSION,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "project_id": project_id,
        "plan_id": plan_id,
        "generation_report": {"tidal_echo_foundation": FOUNDATION_VERSION, "model_generated_manuscript_prose": False},
        "plan_status": "APPROVED",
        "pov": "THIRD_PERSON_LIMITED: 林遥 only",
        "chapters": 12,
        "target_chinese_characters_per_chapter": {"minimum": 2500, "target": 3000, "maximum": 3500},
        "world_entity_ids": entity_ids,
        "character_ids": character_ids,
        "story_thread_ids": thread_ids,
        "canon_fact_ids": canon_ids,
        "reveal_character_permissions": {key: [character_ids[name] for name in names] for key, names in reveal_characters.items()},
        "secret_canon_fact_count": sum(item["fact_type"] == "SECRET_CANON" for item in canon_facts),
        "source_revision": "human-authored foundation based on user-provided premise",
        "model_generated_manuscript_prose": False,
        "files": {name: _sha(WORKSPACE / name) for name in files},
    }
    (WORKSPACE / "foundation-manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    summary["story_seed"] = STORY_SEED
    summary["foundation_status"] = "SETTING_AUDITED_PLAN_APPROVED"
    summary["foundation_version"] = FOUNDATION_VERSION
    summary["foundation_manifest"] = str(WORKSPACE / "foundation-manifest.json")
    summary["plan_id"] = plan_id
    summary["chapters_planned"] = 12
    summary["chapters_created"] = 0
    (WORKSPACE / "workspace-summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return manifest


def _render_setting_document(project_id, character_ids, entity_ids, thread_ids, canon_ids, plan_id) -> str:
    cast = "\n".join(
        f"### {item['name']} · {item['age']}岁 · {item['role']}\n\n"
        f"{item['profile']['background']}\n\n"
        f"- 欲望：{item['goals']['external']}\n"
        f"- 内在变化：{item['goals']['internal']}\n"
        f"- 性格：{json.dumps(item['personality'], ensure_ascii=False)}\n"
        f"- 声音：{json.dumps(item['voice_profile'], ensure_ascii=False)}\n"
        f"- 开篇认知边界：{item['profile']['knowledge_boundary']}\n"
        f"- 角色 ID：`{character_ids[item['key']]}`"
        for item in CHARACTERS
    )
    entities = "\n".join(
        f"- **{item['name']}**（{item['entity_type']}）：{json.dumps(item['profile'], ensure_ascii=False)} `id={entity_ids[item['key']]}`"
        for item in WORLD_ENTITIES
    )
    canon = "\n".join(
        f"- `{item['key']}` / {item['fact_type']}：{item['proposition']} `id={canon_ids[item['key']]}`"
        for item in [
            {"key":"timeline","fact_type":"CORE_CANON","proposition":"2042-09-17灰汐夜到2062-09-17潮镜投运日相差整二十年。"},
            {"key":"system_limits","fact_type":"CORE_CANON","proposition":"潮镜只给出概率和带版本的分区建议，不知道未接入信息。"},
            {"key":"weather_limits","fact_type":"CORE_CANON","proposition":"百年重现概率是风险估计，不是精确周期或预言。"},
            {"key":"old_chain","fact_type":"SECRET_CANON","proposition":"七灯人工潮标与无线电在2042年发出过北向信号，第4章前不得作为已知事实。"},
            {"key":"lin_zhiyuan","fact_type":"SECRET_CANON","proposition":"林知远值守七号线并在救援中遇难，第9章前不得作为林遥已知事实。"},
            {"key":"lin_jing_redaction","fact_type":"SECRET_CANON","proposition":"林静按幸存者请求删去姓名索引但保留信号内容，第8章前不得揭示。"},
            {"key":"official_revision","fact_type":"SECRET_CANON","proposition":"事故报告将延误闸门改写为自然潮位突变，第9章前不得揭示。"},
            {"key":"current_root_cause","fact_type":"SECRET_CANON","proposition":"三条当前警报来自不同快照，热修复隐藏分歧且潮标时钟迟滞，第7章前不得揭示。"},
        ]
    )
    threads = "\n".join(f"- {item['title']}：{item['goal']} `id={thread_ids[item['key']]}`" for item in THREADS)
    foreshadows = "\n".join(f"- {item['id']}：{item['plant']}（第{item['plant_chapter']}章）→ {item['payoff']}（第{item['payoff_chapter']}章）" for item in FORESHADOWS)
    return f"""# 《潮汐回声》故事圣经

版本：foundation v1。本文是作者工作设定，建立于真实模型能力验收之前；不包含 AI 生成小说正文。

## 核心故事

{STORY_SEED}

### 核心问题与主题

当系统给出彼此冲突的风险建议，谁有权选择、谁承担后果？公开可复核的事实如何与幸存者隐私共存？故事不将技术系统塑造成有意志的反派，也不以单个坏人解释城市制度问题。

## POV 合约

全书唯一采用林遥的第三人称限知视角。林遥没看到、没听到、没读到的内容不能以全知事实写出。她可以推断，但叙述要保留推断标记。其他角色的秘密须通过林遥可观察的行动、对话、证据或经核验记录揭示。十二章不切换主视角。

## 栖潮城与技术规则

{entities}

### 风暴与预警因果

1. “青鳞”风暴的百年重现概率只表示模型所估的风险等级，不代表每百年一次，也不保证路径。
2. 潮镜由风场、潮位、海堤、闸门和疏散子系统组成。每条警报对应特定模型版本和观测时点。
3. 2062年热修复把多个不同快照的分歧压成单条摘要，造成三条消息看似互相否定。它没有篡改底层观测，也不是唯一根因。
4. 七号潮标的机械刻度仍能读数，但现代接口有盐蚀丢包与时钟偏移，约十一分钟的迟滞必须由现场复核发现。
5. 七灯联络链是2042年的人工机械潮标/无线电网络，不是旧版潮镜或人工智能。它只能记录人工观测、联络和路线信号。
6. 北脊坡道不是无条件安全路线：需实测低潮窗口、单向分批、观察员回执和明确撤回阈值。
7. 风暴行动必须给社区一条具体可执行的下一步，也须承认设备损失、通信中断与未能联络到的居民。

## 时间线

{_timeline_document()}

## 主要人物

{cast}

## 人物知识边界

| 角色 | 开篇知道 | 开篇不知道 | 允许揭示节点 |
|---|---|---|---|
| 林遥 | 潮镜值班流程、三条警报、父亲失踪的家庭说法 | 七灯人工链、父亲真实岗位、母亲删名、官方报告改写 | 纸带第3-4章；当前根因第7章；家族与报告第8-9章 |
| 林静 | 2042年无线电值班、幸存者请求、删节缘由 | 当前热修复的具体分支实现 | 第8章证词；第9章交叉证据 |
| 方岑 | 纸带与旧档格式，认识值班流程 | 被移交部门扣留的完整签字链 | 第4章旧信号；第8-9章原件交叉核验 |
| 许峤 | 自己批准的2062热修复与当前调度 | 七灯旧记录来源 | 第5章热修复；第7章因果链 |
| 段祺 | 七号潮标和维修状况 | 2042年人工信号与家族史 | 第6章维修迟滞；第10章路线复核 |
| 乔雯 | 居民实际接收与回执状态 | 模型内部版本差异、2042年档案 | 第7章后获得公开版本说明 |

**约束：** 角色秘密只存于作者设定、锁定事实和分阶段揭示计划。未在正式场景揭示前，不把它写入角色已知知识或正文视角。

## 锁定事实与揭示条件

{canon}

五项 SECRET_CANON 已在项目中设为 LOCKED reveal constraint。最低证据要求记录在项目设置中；锁定事实并不等于角色开篇可读。

## 主要剧情线程

{threads}

## 伏笔与回收

{foreshadows}

## 预设结局

风暴峰值期间，栖潮城通过显示模型分歧、人工复核七号潮标、北脊坡道分批疏散和闸门泄压，完成主要撤离。部分潮汐能设备受损、外环短时断电，未联络到的人数必须由正文如实交代。风暴后公开脱敏时间线、原始数据哈希、热修复签署记录及仍未知事项；幸存者姓名按本人授权选择披露。独立审计启动，历史责任不在本卷被“一次性解决”。

## 项目对象 ID

- project: `{project_id}`
- approved plan: `{plan_id}`
- characters: `{json.dumps(character_ids, ensure_ascii=False)}`
- world entities: `{json.dumps(entity_ids, ensure_ascii=False)}`
"""


def _timeline_document() -> str:
    return """| 日期/时段 | 事件 | 开篇认知状态 |
|---|---|---|
| 2035-02 | 林遥出生 | 公共事实 |
| 2042-09-17 夜 | 灰汐夜；旧港务七灯联络链发出人工北向信号；林知远参与七号线救援并遇难 | 开篇锁定秘密；按第4/8/9章分批揭示 |
| 2042-09-18 | 事故报告称潮位突变不可预见；九名幸存者请求隐藏姓名 | 报告版本改写与林静删名分属不同层次，第8-9章核验 |
| 2042-10 | 港务档案迁移，原始纸带、接收簿和删节索引分散保存 | 第3-4章先发现物件，不先确认因果 |
| 2042-09-17 后20年 | 七灯人工信号的纸带日期与潮镜投运日期形成整二十年差 | 绝对日期约束，开篇可见矛盾 |
| 2062-09-17 00:00 | 潮镜正式投运 | 公共事实 |
| 2062-09-17 06:10 | 三条带不兼容快照的警报触发 | 当前主线起点 |
| 2062-09-17 06:10-20:00 | 档案调查、母亲证词、潮标现场复核、社区路线准备 | 12章前10章范围 |
| 2062-09-17 20:00-23:30 | 青鳞风暴过外环；人工中继与分批撤离；闸门泄压 | 第11章；有设施损失 |
| 2062-09-18 06:00-中午 | 发布脱敏证据包和独立审计公告 | 第12章；隐私授权保留 |
"""


def _setting_audit(plan: dict[str, Any]) -> str:
    check_names = [chapter["title"] for chapter in plan["chapters"]]
    assert len(check_names) == 12 and len(set(check_names)) == 12
    assert all(chapter["pov_mode"] == "THIRD_PERSON_LIMITED" for chapter in plan["chapters"])
    assert all(chapter["target_words"] == 3200 for chapter in plan["chapters"])
    assert [chapter["number"] for chapter in plan["chapters"]] == list(range(1, 13))
    assert [chapter["arc_number"] for chapter in plan["chapters"]] == [1]*4 + [2]*4 + [3]*4
    assert all(3 <= len(chapter["scene_beats"]) <= 6 for chapter in plan["chapters"])
    assert all(chapter["objective"] and chapter["conflict"] and chapter["end_state"] for chapter in plan["chapters"])
    foreshadow_create = [
        item["foreshadow_ref"]
        for chapter in plan["chapters"]
        for item in chapter.get("foreshadow_create", [])
    ]
    foreshadow_payoff = [
        item["foreshadow_ref"]
        for chapter in plan["chapters"]
        for item in chapter.get("foreshadow_payoff", [])
    ]
    expected_foreshadows = {item["id"] for item in FORESHADOWS}
    assert len(foreshadow_create) == len(set(foreshadow_create))
    assert len(foreshadow_payoff) == len(set(foreshadow_payoff))
    assert set(foreshadow_create) == expected_foreshadows
    assert set(foreshadow_payoff) == expected_foreshadows
    return """# 《潮汐回声》设定与剧情一致性审查

审查日期：2026-11-25（Asia/Shanghai）

## 已通过的确定性检查

- 年份一致：林遥2035年出生，故事发生于2062年，年龄27岁。
- 灰汐夜日期为2042-09-17，潮镜投运为2062-09-17，旧纸带时间戳与投运日相差整二十年。
- 旧信号由七盏实体潮标和人工无线电发出；不需要潮镜、AI预知或时间穿越来解释。
- 当前三条警报分歧有两条独立原因：模型快照和分支时间不同；七号潮标另有约十一分钟的现场迟滞。两者不得混成单一“AI故障”。
- 三幕分为第1-4、5-8、9-12章，每幕4章；章节编号连续。计划采用3200引擎字数目标、2700引擎字数下限和3600上限来补偿英文/数字计数；正文验收另直接统计中文字，要求2500-3500字。
- 12章都采用林遥第三人称限知。人物不知道的内容按第4/7/8/9章逐步揭示。
- 6名主要角色各有行动目标、边界和对话风格；没有角色承担纯粹解释工具的唯一职责。
- 10项伏笔均有铺设章与计划回收章；F02时间戳、F04节奏、F07潮标迟滞分别对应核心真相和救援行动。
- 结局不宣称系统、历史责任或风暴损失完全解决；隐私披露设为独立同意流程。

## 需要正文验证的风险

- 技术根因不能仅靠口头解释成立；须在正文展示快照时点、热修复字段和潮标机械读数之间的可核对关系。
- 林知远的身份与遇难事实必须由纸带、值班簿和交接记录相互印证，不能由母亲单独口述就定案。
- “被改写的事故报告”必须限制在已展示的版本差异和签字链范围内，不能扩大成全体官员串谋。
- 北脊坡道是否可走必须由现场测量、通行批次和撤回阈值支持；古老路线本身不等于安全。
- 风暴损失、撤离进度和人员未联系状态须进入正式正文与状态记录，不可在结局中凭旁白消除。
- AI Critic 的 PASS 只能说明对应技术审核协议完成；不代表人物、情感或读者体验达标。

## 阶段边界

本文件与设定文档及12章计划由作者任务输入和本地规划整理形成，不是模型生成小说正文。设定冲突审查通过后，下一步才进入逐章真实模型创作。
"""


def main() -> None:
    global WORKSPACE
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, default=WORKSPACE)
    args = parser.parse_args()
    WORKSPACE = args.workspace.resolve()
    manifest = build_foundation()
    print(json.dumps({"status": "SETTING_AUDITED_PLAN_APPROVED", "project_id": manifest["project_id"], "plan_id": manifest["plan_id"], "characters": len(manifest["character_ids"]), "world_entities": len(manifest["world_entity_ids"]), "canon_facts": len(manifest["canon_fact_ids"]), "chapters": manifest["chapters"], "prose_generated": manifest["model_generated_manuscript_prose"]}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
